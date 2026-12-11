# FitCore API

Use Node.js 24 and run `npm ci`. The API defaults to port 4000 and uses the `/api/v1` prefix. Development Swagger is at `/api/docs`.

## Firebase Emulator Suite

1. Install Java 21 and the Firebase CLI.
2. Copy `.env.example` to `.env`. Set `FIREBASE_PROJECT_ID=demo-fitcore` and `FIREBASE_STORAGE_BUCKET=demo-fitcore.appspot.com`. Enable all three emulator host variables and leave the service account fields empty.
3. Start the emulators with `firebase emulators:start --project demo-fitcore --only auth,firestore,storage`.
4. Start the API with `npm run start:dev`.

Run `npm run lint`, `npm run typecheck`, and `npm test` for lint, TypeScript and Jest. Run the API integration test with `firebase emulators:exec --project demo-fitcore --only auth,firestore,storage "npm run test:emulator"`. Use fresh emulator state because the test bootstraps the first administrator.

Run `npm run build` followed by `npm run seed:categories` against fresh emulators to insert the default age and payment categories. Run `npm run seed:demo` for categories plus sample membership, workout, nutrition and inventory records. These commands only run in emulator mode and repeated runs preserve existing records. Create a local administrator separately.

Member search matches the start of the full name or the member ID. Firestore uses normalized fields and composite indexes to serve the query and uses a document cursor for paging. Matching is case-insensitive. Searching by a surname alone will match when it begins the stored full name.

## Firebase project and initial administrator

Create a Firebase project with Firestore and Cloud Storage. Enable Email/Password in Firebase Authentication. Disable end-user signup in the project's Authentication settings. Register a Firebase web app for the frontend. Deploy the included Firestore and Storage rules using the explicit target project. [Firebase Authentication user settings](https://firebase.google.com/docs/auth/users/)

Set the backend project ID, bucket, service account email and private key in the server environment. Set the frontend origin in `FRONTEND_URL`. Production requires HTTPS and disables Swagger and emulator connections.

Create the initial staff account through the Firebase Authentication console or an administrative tool. Verify its email in production, set `FITCORE_ADMIN_EMAIL` to that address in the backend environment and run `npm run build` followed by `npm run bootstrap:admin`. Bootstrap grants administrator access to that one Firebase UID and can be repeated safely for the same UID. Use Firebase Auth's password reset flow to set the staff password.
