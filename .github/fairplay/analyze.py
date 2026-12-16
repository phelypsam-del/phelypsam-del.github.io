#!/usr/bin/env python3
"""Knightfall fair play: check finished online games with real Stockfish.

Runs on GitHub Actions (see .github/workflows/fairplay.yml). It asks the accounts server for games
nobody has checked yet, replays each one through Stockfish, and sends back how closely the player's
moves matched the engine. The server decides what counts as suspicious.

Per player move (opening, forced moves, moves played after a hint and already-decided positions are skipped):
  - centipawn loss: how much worse the move was than Stockfish's best (0 = perfect)
  - top match: whether it was Stockfish's first choice (only counted when there were other decent moves)
"""
import json, math, os, subprocess, sys, time, urllib.request

API = os.environ.get('FAIRPLAY_API', 'https://knightfall-accounts.phelypsam.workers.dev')
DEPTH = int(os.environ.get('FAIRPLAY_DEPTH', '14'))
MAX_GAMES = int(os.environ.get('FAIRPLAY_MAX_GAMES', '30'))
TIME_BUDGET = float(os.environ.get('FAIRPLAY_SECONDS', '1500'))
BOOK_PLIES = 10      # each side's first 5 moves are opening theory
DECIDED = 400        # average loss leaves out moves when one side is already this far ahead (centipawns)
ONLY_MOVE = 150      # top-match only counts when the second-best move is within this of the best
CAP = 500            # one blunder counts as at most this much loss
MATE = 2000


def oidc_token():
    url = os.environ.get('ACTIONS_ID_TOKEN_REQUEST_URL')
    tok = os.environ.get('ACTIONS_ID_TOKEN_REQUEST_TOKEN')
    if not url or not tok:
        sys.exit('No GitHub sign-in token: this script runs only inside the fairplay workflow.')
    req = urllib.request.Request(url + '&audience=knightfall-fairplay', headers={'Authorization': 'Bearer ' + tok})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)['value']


def call(path, token, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(API + path, data=data, method='GET' if body is None else 'POST',
                                 headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
                                          'User-Agent': 'knightfall-fairplay'})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


class Engine:
    def __init__(self, path='stockfish'):
        self.p = subprocess.Popen([path], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
        self.send('uci'); self.wait('uciok')
        self.send('setoption name Threads value %d' % max(1, os.cpu_count() or 1))
        self.send('setoption name Hash value 128')
        self.send('setoption name MultiPV value 2')
        self.send('isready'); self.wait('readyok')
        self.name = 'stockfish'

    def send(self, s):
        self.p.stdin.write(s + '\n'); self.p.stdin.flush()

    def wait(self, word):
        while True:
            line = self.p.stdout.readline()
            if not line:
                raise RuntimeError('engine stopped')
            if line.startswith('id name'):
                self.name = line[8:].strip()
            if line.strip().startswith(word):
                return line

    def analyse(self, moves):
        """Score (side to move's view) of the best and second-best line, and the best move."""
        self.send('position startpos' + (' moves ' + ' '.join(moves) if moves else ''))
        self.send('go depth %d' % DEPTH)
        lines = {}
        while True:
            line = self.p.stdout.readline()
            if not line:
                raise RuntimeError('engine stopped')
            if line.startswith('info') and ' score ' in line:
                t = line.split()
                mp = int(t[t.index('multipv') + 1]) if 'multipv' in t else 1
                i = t.index('score'); kind, v = t[i + 1], int(t[i + 2])
                sc = v if kind == 'cp' else (MATE - abs(v)) * (1 if v > 0 else -1) if v != 0 else -MATE
                lines[mp] = sc
            elif line.startswith('bestmove'):
                bm = line.split()[1]
                return lines.get(1, 0), lines.get(2), (None if bm == '(none)' else bm)

    def new_game(self):
        self.send('ucinewgame'); self.send('isready'); self.wait('readyok')


def check_game(eng, g):
    moves = g['mv'].split()
    side = 0 if g['side'] == 'w' else 1
    hints = {int(x) for x in str(g.get('hp') or '').split() if x.isdigit()}  # plies where the player had asked for a hint
    eng.new_game()
    evals = [eng.analyse(moves[:i]) for i in range(len(moves) + 1)]
    out, cpls, matches, accs = [], [], [], []
    for i, mv in enumerate(moves):
        if i % 2 != side:
            continue
        best, second, bm = evals[i]
        after = -evals[i + 1][0]
        cpl = max(0, min(CAP, best - after))
        if i in hints:
            out.append([i, None, None, 'hint']); continue
        if i < BOOK_PLIES:
            out.append([i, None, None, 'book']); continue
        if second is None:
            out.append([i, None, None, 'forced']); continue
        accs.append(accuracy(best, after))
        if abs(best) <= DECIDED:
            cpls.append(cpl)
        m = None
        if best - second <= ONLY_MOVE and abs(best) < 1500:
            m = 1 if mv == bm else 0
            matches.append(m)
        out.append([i, cpl, m, bm])
    n = len(cpls)
    return {
        'id': g['id'], 'n': n, 'acpl': (sum(cpls) / n) if n else None,
        't1n': len(matches), 't1': (sum(matches) / len(matches)) if matches else None,
        'na': len(accs), 'acc': (sum(accs) / len(accs)) if accs else None,
        'depth': DEPTH, 'engine': eng.name, 'moves': out,
    }


def win_pct(cp):
    return 50 + 50 * (2 / (1 + math.exp(-0.00368208 * max(-MATE, min(MATE, cp)))) - 1)


def accuracy(best, after):
    """How good one move was, 0-100, from the drop in winning chances (the formula lichess uses)."""
    drop = max(0.0, win_pct(best) - win_pct(after))
    return max(0.0, min(100.0, 103.1668 * math.exp(-0.04354 * drop) - 3.1669))


def main():
    start = time.time()
    token = oidc_token()
    games = call('/fairplay/pending?n=%d' % MAX_GAMES, token)['games']
    print('%d game(s) waiting' % len(games))
    if not games:
        return
    eng = Engine()
    for g in games:
        if time.time() - start > TIME_BUDGET:
            print('Out of time; the rest wait for the next run'); break
        try:
            res = check_game(eng, g)
        except Exception as e:  # a broken record: mark it checked so it doesn't block the queue
            print('game %s: could not check (%s)' % (g['id'], e))
            res = {'id': g['id'], 'n': 0, 'acpl': None, 't1n': 0, 't1': None, 'na': 0, 'acc': None, 'depth': DEPTH, 'engine': eng.name, 'moves': []}
            eng = Engine()
        if time.time() - start > 3000:
            token = oidc_token()
        r = call('/fairplay/result', token, res)
        print('game %s: %d moves counted, accuracy %s, avg loss %s, top match %s -> level %s' % (
            g['id'], res['n'], None if res['acc'] is None else round(res['acc'], 1), None if res['acpl'] is None else round(res['acpl'], 1),
            None if res['t1'] is None else '%d%%' % round(res['t1'] * 100), r.get('level')))


if __name__ == '__main__':
    main()
