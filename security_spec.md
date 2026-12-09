# LANOFLIX Security Specification (Firestore Rules)

## 1. Data Invariants
1. Only the verified owner account (`request.auth.uid == userId`, `request.auth.token.email_verified == true`, `request.auth.token.email == 'lanostudio@gmail.com'`) can read or write `/users/{userId}` or `/users/{userId}/progress/{mediaId}`.
2. A `WatchProgress` document at `/users/{userId}/progress/{mediaId}` cannot be created or updated unless the parent `/users/{userId}` document exists, and `ownerId` matches `request.auth.uid` and `mediaId` matches the path `{mediaId}`.
3. Document IDs (`userId`, `mediaId`) must match `^[a-zA-Z0-9_\-]+$` with strict max lengths (`<= 128` and `<= 80`) to prevent path/ID poisoning.
4. All strings and arrays have strict max size caps (`tgSession <= 1024`, `myList <= 100`), preventing Denial-of-Wallet storage bloat.
5. `createdAt` and `ownerId` are immutable once written; `createdAt`/`updatedAt` must equal `request.time`.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. Unauthenticated read of `/users/owner1`.
2. Unverified email (`email_verified: false`) matching owner email reading `/users/owner1`.
3. Wrong user email reading/writing `/users/owner1`.
4. Owner attempting to list `/users` collection (`allow list: if false`).
5. Creating `/users/owner1` with ghost field `isAdmin: true`.
6. Creating `/users/owner1` with mismatched `ownerId: "attacker"`.
7. Creating `/users/owner1` with oversized `tgSession` (> 1024 chars).
8. Updating `/users/owner1` trying to mutate `createdAt` or `ownerId`.
9. Updating `/users/owner1` with spoofed future `updatedAt` != `request.time`.
10. Creating `/users/owner1/progress/ep1` when parent `/users/owner1` does not exist.
11. Creating `/users/owner1/progress/ep1` with invalid `source: "pirate"` or negative `currentTime: -10`.
12. Creating `/users/owner1/progress/ep1` with `myList` or oversized `title` (> 160 chars).
