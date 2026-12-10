# Turning on "Sign in with Google" for Hammerfall Games

Sign-in uses **Firebase** (free, by Google). It saves each player's chess rating and win/loss record to their Google account, so it follows them to any device. Until you finish these steps, the sign-in button just says it isn't set up yet, and everything else works normally.

## 1. Create a Firebase project (about 2 minutes)
1. Go to <https://console.firebase.google.com> and sign in with your Google account.
2. Click **Create a project**, name it (for example `hammerfall-games`), and finish the wizard. You can turn Google Analytics off.

## 2. Turn on Google sign-in
1. In the left menu: **Build → Authentication → Get started**.
2. **Sign-in method** tab → **Google** → switch **Enable** on → pick a support email → **Save**.
3. **Settings** tab → **Authorized domains** → **Add domain** → `phelypsam-del.github.io`.

## 3. Create the database
1. Left menu: **Build → Firestore Database → Create database**.
2. Pick a location near you and start in **production mode**.
3. Open the **Rules** tab, replace everything with the rules below, and click **Publish**.
   They let each signed-in player read and write **only their own** save data. The worldwide leaderboard in Knightfall can be read by anyone, but each player can only change their own entry: a short name (first name + last initial), photo, rating, games played and crowns.

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /players/{uid} {
      allow read, write: if request.auth != null && request.auth.uid == uid;
    }
    // Public leaderboard: anyone can read it, but players can only write their own entry
    match /leaderboard/{uid} {
      allow read: if true;
      allow write: if request.auth != null && request.auth.uid == uid
        && request.resource.data.keys().hasOnly(['name', 'photo', 'rating', 'games', 'crowns', 'chuck', 'updatedAt'])
        && request.resource.data.rating is int && request.resource.data.rating >= 100 && request.resource.data.rating <= 3500;
    }
    // Public match history: anyone can read it, players can only write their own (max 30 games)
    match /history/{uid} {
      allow read: if true;
      allow write: if request.auth != null && request.auth.uid == uid
        && request.resource.data.keys().hasOnly(['games', 'updatedAt'])
        && request.resource.data.games is list && request.resource.data.games.size() <= 30;
    }
  }
}
```

## 4. Connect the website
1. Click the gear icon → **Project settings** → scroll to **Your apps** → click the **`</>`** (Web) icon.
2. Give it a nickname (for example `games site`) and click **Register app**. You don't need Firebase Hosting.
3. Copy the `firebaseConfig = { ... }` block it shows you.
4. Paste it into `games/firebase-config.js`, replacing `null`, so it reads `export const firebaseConfig = { ... };`.
   (Or send the block to Claude and it will add it for you.)

The values in that block are safe to publish. They only identify your project, and the rules in step 3 are what protect players' data.

## Online play (Knightfall)

Online games use **Anonymous** sign-in (Authentication → Sign-in method → Anonymous → Enable, with auto clean-up on) so people can play without a Google account, plus this block inside the Firestore rules, next to `players` and `leaderboard`:

```
match /games/{code} {
  allow read: if request.auth != null;
  allow create: if request.auth != null
    && request.resource.data.host == request.auth.uid
    && request.resource.data.guest == null
    && request.resource.data.events.size() == 0
    && request.resource.data.status in ['waiting', 'public'];
  allow update: if request.auth != null && (
    (resource.data.guest == null && resource.data.host != request.auth.uid
      && request.resource.data.guest == request.auth.uid
      && request.resource.data.status == 'playing'
      && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['guest', 'guestName', 'status', 'updatedAt']))
    ||
    ((request.auth.uid == resource.data.host || request.auth.uid == resource.data.guest)
      && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['events', 'status', 'updatedAt'])
      && (request.resource.data.events == resource.data.events
        || (request.resource.data.events.size() == resource.data.events.size() + 1
          && request.resource.data.events.hasAll(resource.data.events)
          && request.resource.data.events[request.resource.data.events.size() - 1].from == request.auth.uid)))
  );
}
```

Only the two players in a game can add moves, each move is signed with the sender's id, and earlier moves can never be edited.


## Sign in with Apple (optional)

The Apple button is built but hidden. To turn it on, set `APPLE_SIGNIN = true` near the top of `games/auth.js` after the steps below. It needs an Apple Developer account (paid, $99/year) to switch on:

1. **Apple Developer → Certificates, Identifiers & Profiles**
   - **Identifiers → App IDs**: make (or open) an App ID and tick **Sign in with Apple**.
   - **Identifiers → Services IDs**: make one (for example `io.github.phelypsam-del.signin`), tick **Sign in with Apple**, click **Configure**, pick the App ID, and add:
     - Domain: your Firebase auth domain (from `firebase-config.js`, e.g. `your-project.firebaseapp.com`)
     - Return URL: `https://your-project.firebaseapp.com/__/auth/handler`
   - **Keys**: make a key with **Sign in with Apple** ticked, download the `.p8` file, and note the **Key ID**.
2. **Firebase console → Authentication → Sign-in method → Add new provider → Apple → Enable**, then fill in the **Services ID**, your **Apple Team ID**, the **Key ID** and the contents of the `.p8` file. Save.

Players who sign in with Apple can choose to hide their email; their leaderboard name comes from the name they share with Apple.


## Friend games (no account, no Firebase)

Knightfall's "Invite a friend" and "Have a code?" connect the two devices directly (WebRTC), using the free PeerJS service only to find each other.
They don't use Firebase at all, so they work even if the Firestore rules are missing. Games where either player isn't signed in with Google aren't rated.
Quick match and ratings still use Firebase and need the `games` rule above.


## Username + password accounts (Cloudflare, not Firebase)

Players can create an account with just a username and password. These accounts don't use Firebase at all:
they live on a Cloudflare Worker called `knightfall-accounts` (https://knightfall-accounts.phelypsam.workers.dev) with a D1 database
`knightfall-accounts` on the Hammerfall Cloudflare account. The Worker's source is in `accounts-worker/worker.js`.

- The browser scrambles the password (100,000 rounds of PBKDF2, salted with the username) before sending it; the server scrambles that again with its own random salt. Real passwords are never sent or stored.
- 8 wrong passwords in a row locks that username for 10 minutes.
- Knightfall progress (rating, crowns, history, academy, tutorials) saves to the account, so it follows the player to any device.
- There's no email, so there's no password reset.
- Username accounts play online games unrated. Rated online play and the worldwide leaderboard still use Google sign-in (Firebase).
