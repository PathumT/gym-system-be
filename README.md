# FitCore API

Use Node.js 24 and run `npm ci`. The API listens on loopback at port 4000 with the `/api/v1` prefix. Development Swagger is at `/api/docs`. Anyone who can reach the API can use its gym features. Keep it on the local machine.

## Local Firebase emulators

1. Install Java 21 and the Firebase CLI.
2. Run `firebase emulators:start --project demo-fitcore --only firestore,storage`.
3. In a second terminal, run `npm run start:demo`. This uses the running emulators without changing the cloud settings in `.env`.

To start with sample business records, use `npm run start:demo -- --seed` in step 3. The seed only writes to the local demo emulators.

Run `npm run lint`, `npm run typecheck`, and `npm test` for lint, TypeScript and Jest. Run the API integration test against fresh emulators with `firebase emulators:exec --project demo-fitcore --only firestore,storage "npm run test:emulator"`.

## Cloud Firestore and Storage

Copy `.env.example` to `.env` if needed. Set the Firebase project ID, bucket, service account email, private key, and exact frontend origin. Keep credentials in the backend configuration. The cloud service account controls the API's access to Firestore and Storage.

Set IMAGE_STORAGE=firestore in the backend .env to store uploads in Firestore without a provisioned Storage bucket. Restart the API after changing this setting. This applies to member photos, fitness progress photos, product images and gym logos. Each file uses up to four 768 KiB documents, with additional Firestore reads, writes and storage usage. Include the image collections in backups and keep direct client access denied. The default IMAGE_STORAGE=bucket uses Firebase Storage. Existing images retain their original storage location until replaced.
