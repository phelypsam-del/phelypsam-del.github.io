#!/usr/bin/env python3
"""Knightfall fair play: check finished online games with real Stockfish.

Runs on GitHub Actions (see .github/workflows/fairplay.yml). It asks the accounts server for games
nobody has checked yet, replays each one through Stockfish, and sends back how closely the player's
moves matched the engine. The server decides what counts as suspicious.

Per player move (opening, forced moves, moves played after a hint and already-decided positions are skipped):
  - centipawn loss: how much worse the move was than Stockfish's best (0 = perfect)
  - top match: whether it was Stockfish's first choice (only counted when there were other decent moves)
  - top-3 match: whether it was one of Stockfish's three best moves
  - only-move positions ("hard"): the best move is much better than anything else; people miss these far more than engines
  - think time (sent by the game): engines make players' times flat, and hard moves come as fast as easy ones
  - leaving the page during the player's turn (sent by the game): moves right after coming back are compared with the rest
"""
import json, math, os, subprocess, sys, time, urllib.error, urllib.request

API = os.environ.get('FAIRPLAY_API', 'https://knightfall-accounts.phelypsam.workers.dev')
DEPTH = int(os.environ.get('FAIRPLAY_DEPTH', '16'))
MAX_GAMES = int(os.environ.get('FAIRPLAY_MAX_GAMES', '30'))
TIME_BUDGET = float(os.environ.get('FAIRPLAY_SECONDS', '1500'))
BOOK_PLIES = 10      # each side's first 5 moves are opening theory
DECIDED = 400        # average loss leaves out moves when one side is already this far ahead (centipawns)
ONLY_MOVE = 150      # top-match only counts when the second-best move is within this of the best
CAP = 500            # one blunder counts as at most this much loss
MATE = 2000
HARD_GAP = 120      # an only-move position: the best move is at least this much better than the second best
HARD_MAX = 600      # ...and the game isn't already decided
FAST_DS = 30        # a 'fast' move: 3 seconds or less (tenths of a second)


TOKEN_MAX_AGE = float(os.environ.get('FAIRPLAY_TOKEN_MAX_AGE', '120'))  # GitHub's sign-in token is only good for about 5 minutes, so get a new one well before that


class Auth:
    """GitHub sign-in token for the accounts server, fetched again whenever it's getting old."""
    def __init__(self):
        self.url = os.environ.get('ACTIONS_ID_TOKEN_REQUEST_URL')
        self.req_tok = os.environ.get('ACTIONS_ID_TOKEN_REQUEST_TOKEN')
        if not self.url or not self.req_tok:
            sys.exit('No GitHub sign-in token: this script runs only inside the fairplay workflow.')
        self.value, self.at = None, 0.0

    def token(self, fresh=False):
        if fresh or self.value is None or time.time() - self.at > TOKEN_MAX_AGE:
            req = urllib.request.Request(self.url + '&audience=knightfall-fairplay', headers={'Authorization': 'Bearer ' + self.req_tok})
            with urllib.request.urlopen(req, timeout=30) as r:
                self.value = json.load(r)['value']
            self.at = time.time()
        return self.value


def call(path, auth, body=None):
    """Ask the accounts server. A 401 (token no longer accepted) gets one retry with a brand-new token."""
    data = None if body is None else json.dumps(body).encode()
    for attempt in (0, 1):
        req = urllib.request.Request(API + path, data=data, method='GET' if body is None else 'POST',
                                     headers={'Authorization': 'Bearer ' + auth.token(fresh=attempt == 1),
                                              'Content-Type': 'application/json', 'User-Agent': 'knightfall-fairplay'})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code != 401 or attempt == 1:
                raise


class Engine:
    def __init__(self, path='stockfish'):
        self.p = subprocess.Popen([path], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
        self.send('uci'); self.wait('uciok')
        self.send('setoption name Threads value %d' % max(1, os.cpu_count() or 1))
        self.send('setoption name Hash value 128')
        self.send('setoption name MultiPV value 3')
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
        """Score (side to move's view) of the best and second-best line, the best move, and Stockfish's top 3 moves."""
        self.send('position startpos' + (' moves ' + ' '.join(moves) if moves else ''))
        self.send('go depth %d' % DEPTH)
        lines, firsts = {}, {}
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
                if ' pv ' in line:
                    firsts[mp] = t[t.index('pv') + 1]
            elif line.startswith('bestmove'):
                bm = line.split()[1]
                top3 = [firsts[k] for k in sorted(firsts) if k <= 3]
                return lines.get(1, 0), lines.get(2), (None if bm == '(none)' else bm), top3

    def new_game(self):
        self.send('ucinewgame'); self.send('isready'); self.wait('readyok')


def parse_times(g, plies):
    """Think time per ply in tenths of a second (None where unknown), sent by the game."""
    raw = str(g.get('tm') or '').split()
    out = [None] * plies
    for i, x in enumerate(raw[:plies]):
        try:
            v = int(x)
            out[i] = v if v >= 0 else None
        except ValueError:
            pass
    return out


def parse_away(g):
    """Plies whose move came right after the player left the page (switched tab/app) during their turn -> ms away."""
    away = {}
    for part in str(g.get('fl') or '').split():
        try:
            ply, ms = part.split(':')
            away[int(ply)] = away.get(int(ply), 0) + int(ms)
        except ValueError:
            pass
    return away


def mean(a):
    return sum(a) / len(a) if a else None


def check_game(eng, g):
    moves = g['mv'].split()
    side = 0 if g['side'] == 'w' else 1
    hints = {int(x) for x in str(g.get('hp') or '').split() if x.isdigit()}  # plies where the player had asked for a hint
    times, away = parse_times(g, len(moves)), parse_away(g)
    eng.new_game()
    evals = [eng.analyse(moves[:i]) for i in range(len(moves) + 1)]
    out, cpls, matches, accs, top3s = [], [], [], [], []
    hard_hits, hard_times, easy_times, all_times, fast_hard = [], [], [], [], 0
    away_top, away_acc, away_n = [], [], 0
    for i, mv in enumerate(moves):
        if i % 2 != side:
            continue
        best, second, bm, top3 = evals[i]
        after = -evals[i + 1][0]
        cpl = max(0, min(CAP, best - after))
        t, gone = times[i], away.get(i, 0)
        if gone:
            away_n += 1
        if i in hints:
            out.append([i, None, None, 'hint', t, gone, 0]); continue
        if i < BOOK_PLIES:
            out.append([i, None, None, 'book', t, gone, 0]); continue
        if second is None:
            out.append([i, None, None, 'forced', t, gone, 0]); continue
        acc = accuracy(best, after)
        accs.append(acc)
        if abs(best) <= DECIDED:
            cpls.append(cpl)
        m = None
        if best - second <= ONLY_MOVE and abs(best) < 1500:
            m = 1 if mv == bm else 0
            matches.append(m)
        if len(top3) >= 3 and abs(best) < 1500:
            top3s.append(1 if mv in top3 else 0)
        hard = 1 if (best - second >= HARD_GAP and abs(best) <= HARD_MAX) else 0
        if hard:
            hit = 1 if mv == bm else 0
            hard_hits.append(hit)
            if t is not None:
                hard_times.append(t)
                if hit and t <= FAST_DS:
                    fast_hard += 1
        elif t is not None:
            easy_times.append(t)
        if t is not None:
            all_times.append(t)
        if gone:
            away_acc.append(acc)
            if m is not None:
                away_top.append(m)
        out.append([i, cpl, m, bm, t, gone, hard])
    n = len(cpls)
    mt = mean(all_times)
    cv = (math.sqrt(sum((x - mt) ** 2 for x in all_times) / len(all_times)) / mt) if all_times and mt else None
    return {
        'id': g['id'], 'n': n, 'acpl': (sum(cpls) / n) if n else None,
        't1n': len(matches), 't1': (sum(matches) / len(matches)) if matches else None,
        'na': len(accs), 'acc': (sum(accs) / len(accs)) if accs else None,
        'ex': {
            't3n': len(top3s), 't3': mean(top3s),
            'hardN': len(hard_hits), 'hardHit': mean(hard_hits), 'fastHard': fast_hard,
            'tmN': len(all_times), 'tmMean': mt, 'tmCV': cv,
            'hardTime': mean(hard_times), 'easyTime': mean(easy_times),
            'awayEvents': len(away), 'awayMoves': away_n, 'awayMs': sum(away.values()),
            'awayTopN': len(away_top), 'awayTop': mean(away_top), 'awayAcc': mean(away_acc),
        },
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
    auth = Auth()
    games = call('/fairplay/pending?n=%d' % MAX_GAMES, auth)['games']
    print('%d game(s) waiting' % len(games))
    if not games:
        return
    eng = Engine()
    failed = 0
    for g in games:
        if time.time() - start > TIME_BUDGET:
            print('Out of time; the rest wait for the next run'); break
        try:
            res = check_game(eng, g)
        except Exception as e:  # a broken record: mark it checked so it doesn't block the queue
            print('game %s: could not check (%s)' % (g['id'], e))
            res = {'id': g['id'], 'n': 0, 'acpl': None, 't1n': 0, 't1': None, 'na': 0, 'acc': None, 'ex': {}, 'depth': DEPTH, 'engine': eng.name, 'moves': []}
            eng = Engine()
        try:
            r = call('/fairplay/result', auth, res)
        except (urllib.error.URLError, OSError, ValueError) as e:  # the game stays in the queue for the next run
            print('game %s: result not saved (%s), will retry next run' % (g['id'], e))
            failed += 1
            continue
        ex = res.get('ex') or {}
        print('game %s: %d moves counted, accuracy %s, avg loss %s, top match %s, only-moves found %s/%s, left page %s times -> level %s' % (
            g['id'], res['n'], None if res['acc'] is None else round(res['acc'], 1), None if res['acpl'] is None else round(res['acpl'], 1),
            None if res['t1'] is None else '%d%%' % round(res['t1'] * 100),
            round((ex.get('hardHit') or 0) * ex.get('hardN', 0)), ex.get('hardN', 0), ex.get('awayEvents', 0), r.get('level')))

    if failed:
        sys.exit('%d result(s) could not be saved' % failed)


if __name__ == '__main__':
    main()
