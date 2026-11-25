# Nursing-Backend

Node.js/Express REST API on Render, with MongoDB Atlas. It registers nurses and patients with a PIN, issues each account an RSA key pair and a certificate signed by its own CA, and stores nursing visit records.

## Prerequisites

- Node.js 18+
- MongoDB Atlas free cluster (or local MongoDB)

## Setup

```bash
cd Nursing-Backend
npm install
cp .env.example .env     # set MONGODB_URI; see the file for the CA variables
npm run generate-ca      # local dev only: creates ca/ (gitignored)

npm start                # or: npm run dev (nodemon)
curl http://localhost:3000/health
```

**MongoDB URI:** in Atlas, create a free cluster, then **Connect → Drivers** and copy the connection string. Under **Network Access**, allow `0.0.0.0/0` so Render can connect.

## Tests

```bash
npm run test:pin      # PIN hashing and lockout, against an in-memory MongoDB
npm run test:routes   # boots server.js against an in-memory MongoDB with a throwaway CA
npm run test:creds    # key/cert formats match Android (needs a CA: ca/ or CA_* env vars)
```

The first run downloads a MongoDB binary (about 120 MB) for `mongodb-memory-server`.

## Project structure

```
server.js                 Entry point: DB connection, body checks, routes, JSON error handler
models/
  Nurse.js, Patient.js    Accounts: scrypt PIN hash and lockout state (never returned in JSON)
  Record.js               Visit records; one per patient + nurse + date + time
  Credential.js           Each account's key pair and certificate, private key included
routes/
  nurses.js, patients.js  Register, login, profile
  records.js              Upload and read visits
  credentials.js          CA certificate, public credential, verify, rotate, revoke
services/
  pinAuth.js              The only PIN check (checkPin) and read access (authorizeRead)
  credentialService.js    Key and certificate generation (node-forge)
  credentialStore.js      Issue or reuse credentials in MongoDB
scripts/
  generateCA.js           One-time CA creation for local dev
  migrateAccountsWithPin.js  Report, hash plain-text PINs, or reset one account's PIN
  test*.js                See Tests
```

## Authentication

Every route that returns personal data or a private key needs a PIN.

| Caller | How |
| --- | --- |
| Nurse or patient, POST body | `"pin"` field in the JSON body (register, login) |
| Nurse or patient, any other route | `x-pin` header. The PIN is never accepted in the URL, because URLs end up in logs |
| Nurse reading a patient's data | `x-nurse-id` and `x-pin` headers (the nurse's own PIN) |

- **Wrong PIN:** 401. After 5 misses in a row the account is locked for 15 minutes (429), even for the right PIN.
- **Account without a PIN** (created before PINs existed): 403. An administrator sets one with `migrateAccountsWithPin.js --reset`.
- **Private keys** are returned only to the account's owner: on register, login, `GET` with their own PIN, and rotate. A nurse reading a patient never gets the patient's key.
- **Body fields** must be plain values (string, number, boolean or null). Objects and arrays get 400.
- **Errors** are `{ "success": false, "message": "..." }`. A 500 always says `"Server error"`; the details are in the server log.

Any registered nurse can read any patient. There are no care assignments yet.

## API reference

### Nurses

```
POST /api/nurses/register
{ "nurseId": "N101", "name": "Jane Doe", "pointOfCare": "hospital", "pin": "4829",
  "age": 32, "gender": "Female", "contactNo": "9876543210" }
```
- Required: `nurseId`, `name`, `pointOfCare` (`homecare` | `first_responder` | `ambulance` | `hospital`), `pin` (at least 4 characters).
- New ID: 201 with `nurse` and `credentials`.
- Existing ID: needs the account's PIN. 200 with the same stored credentials, so a wiped device can re-provision.
- `credentials` is `{ privateKey, publicKey, certificate, caCertificate }` (base64 PKCS#8, base64 SPKI, PEM, PEM), or `null` with a `credentialError` string if issuing failed.

```
POST /api/nurses/login        { "nurseId": "N101", "pin": "4829" }
GET  /api/nurses/:nurseId     x-pin: 4829
```
Both return `{ nurse, credentials }`.

### Patients

```
POST /api/patients/register
{ "patientId": "AV-2041", "name": "John Doe", "pin": "1357",
  "age": 45, "gender": "Male", "bloodType": "O+", "contactNo": "9123456789",
  "sugar": "...", "height": "...", "weight": "...", "oxygenLevel": "..." }
```
Same rules as nurse registration. Required: `patientId`, `name`, `pin`.

```
POST /api/patients/login           { "patientId": "AV-2041", "pin": "1357" }
GET  /api/patients/:patientId      x-pin: 1357                      (the patient)
GET  /api/patients/:patientId      x-nurse-id: N101, x-pin: 4829    (a nurse)
```
- Returns `{ patient, credentials }`. `credentials` is always `null` for a nurse.
- `patient.details` is the visit history, newest visit first: `{ _id, patientId, nurseId, date, time, bp, hr, temp, oxygenLevel, createdAt }`. `_id` is the record's ID.

An ID used by a nurse can't also get credentials as a patient, and the other way round.

### Records

```
POST /api/records
x-pin: 4829                                   (the uploading nurse's PIN)
{ "patientId": "AV-2041", "nurseId": "N101", "date": "2026-11-25", "time": "14:30",
  "bp": "120/80", "hr": 72, "rr": 16, "temp": 37.0, "oxygenLevel": 98,
  "obs": "Patient stable", "med": "Paracetamol 500mg" }
```
- Required: `patientId`, `nurseId` (a registered nurse), `date` (`yyyy-MM-dd`), `time` (`HH:mm`).
- `date` and `time` are the visit time, not the upload time.
- `hr`, `rr`, `temp` and `oxygenLevel` are numbers. `spo2` is accepted as an alias of `oxygenLevel`.
- New visit: 201 with `recordId`.
- **Same patient, nurse, date and time again:** 200 `"Record already stored"` with the original `recordId`. Retrying after a timeout is safe.
- Invalid fields: 400 naming them.

```
GET /api/records/:patientId            patient or nurse headers, as for GET /api/patients
GET /api/records/:patientId/latest
```
Sorted by visit date and time, newest first, so a late offline upload doesn't show up as "latest".

### Credentials

| Route | Auth | Returns |
| --- | --- | --- |
| `GET /api/credentials/ca` | none | The CA certificate (PEM) |
| `GET /api/credentials/:ownerId` | none | Public key, certificate, serial, dates, revoked flag. Never the private key |
| `GET /api/credentials/verify/:ownerId` | none | `{ valid, role }` or `{ valid: false, reason }` |
| `POST /api/credentials/rotate` | owner's `x-pin` | New key pair and certificate. Body `{ ownerId, role? }` |
| `POST /api/credentials/revoke` | owner's `x-pin` | Marks the credential revoked. Body `{ ownerId, role?, reason? }` |

`role` (`nurse` or `patient`) is needed only when the account has no credential yet. Otherwise the stored role is used.

### Health

```
GET /health → { "status": "OK", "timestamp": "..." }
```

## Deployment (Render)

Production URL: `https://nursing-backend-vp5o.onrender.com`

- Build command `npm install`, start command `node server.js`.
- Environment: `MONGODB_URI`, and the CA as `CA_PRIVATE_KEY_PEM` / `CA_CERT_PEM` (see `.env.example`). Render's disk is wiped on deploy, so `ca/` can't be used there.
- **Free tier:** the instance sleeps after about 15 minutes, and the first request then takes 30 to 60 seconds. Clients should retry; record uploads and registration are safe to repeat.

### One-time upgrade steps (from the plain-text PIN version)

Run these against production in this order:

1. `node scripts/migrateAccountsWithPin.js --hash-plaintext`, **before** deploying. The old code already accepts hashed PINs, so logins keep working.
2. Check for duplicate visits, because the unique index won't build if any exist:
   ```js
   db.records.aggregate([
     { $group: { _id: { p: "$patientId", n: "$nurseId", d: "$date", t: "$time" }, c: { $sum: 1 } } },
     { $match: { c: { $gt: 1 } } }
   ])
   ```
   Delete the extra copies if it returns any.
3. Deploy.
4. Reset accounts that still have no PIN: `node scripts/migrateAccountsWithPin.js --reset=<id> --role=nurse|patient --pin=<pin>`. Running the script with no flags lists the counts.
5. Optional cleanup: `db.details.drop()`, `db.reports.drop()`, and `db.patients.updateMany({}, { $unset: { details: 1, certId: 1 } })`.

## Common issues

| Error | Cause | Fix |
| --- | --- | --- |
| `MongoServerError: Authentication failed` | Wrong credentials in `MONGODB_URI` | Check the user in Atlas → Database Access |
| `CA not found` at boot | No `ca/` and no `CA_*` env vars | `npm run generate-ca` locally, or set the env vars on Render |
| 403 "No PIN set" | Account from before PINs | `migrateAccountsWithPin.js --reset` |
| 429 "Too many wrong PINs" | 5 wrong PINs in a row | Wait 15 minutes, or `--reset` |
| Request times out | Render cold start | Retry after 60 seconds |
