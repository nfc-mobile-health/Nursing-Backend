/**
 * PIN maintenance for Nurse and Patient accounts.
 *
 * Usage:
 *   node scripts/migrateAccountsWithPin.js                      # report accounts with no PIN / plain-text PIN
 *   node scripts/migrateAccountsWithPin.js --hash-plaintext     # hash every plain-text PIN in place
 *   node scripts/migrateAccountsWithPin.js --reset=<id> --role=nurse|patient --pin=<pin>
 *                                                               # set one account's PIN and clear its lockout
 *
 * Run --hash-plaintext BEFORE deploying the scrypt-only verifyPin: the previous code
 * already accepts 'salt:hash', so logins keep working throughout.
 */
const mongoose = require('mongoose');
require('dotenv').config();

const Patient = require('../models/Patient');
const Nurse = require('../models/Nurse');
const { hashPin, isValidPin, isHashedPin } = require('../services/pinAuth');

const arg = (name) => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const NO_PIN = { $or: [{ pin: null }, { pin: '' }] };

async function main() {
    const mongoUri = process.env.MONGODB_URI || 'mongodb://localhost:27017/nursing_reports';
    console.log(`Connecting to MongoDB at: ${mongoUri.replace(/:([^:@]+)@/, ':****@')} ...`);
    await mongoose.connect(mongoUri);

    const resetId = arg('reset');
    if (resetId) {
        const Model = { nurse: Nurse, patient: Patient }[arg('role')];
        const pin = arg('pin');
        if (!Model) throw new Error('--role=nurse|patient is required with --reset');
        if (!isValidPin(pin)) throw new Error('--pin must be at least 4 characters');
        const idField = Model === Nurse ? 'nurseId' : 'patientId';
        const res = await Model.updateOne(
            { [idField]: resetId },
            { pin: hashPin(pin), failedPins: 0, lockedUntil: null }
        );
        console.log(res.matchedCount ? `✅ PIN reset for ${arg('role')} ${resetId}` : `❌ No ${arg('role')} ${resetId}`);
        return;
    }

    for (const [label, Model] of [['Patients', Patient], ['Nurses', Nurse]]) {
        const total = await Model.countDocuments();
        const noPin = await Model.countDocuments(NO_PIN);
        const plain = (await Model.find({ pin: { $nin: [null, ''] } }, { pin: 1 }))
            .filter(a => !isHashedPin(a.pin));
        console.log(`${label}: ${total} total, ${noPin} without PIN, ${plain.length} plain-text PIN`);

        if (process.argv.includes('--hash-plaintext')) {
            let done = 0;
            for (const a of plain) {
                if (!isValidPin(a.pin)) {
                    console.log(`  ⚠️  ${a._id}: stored PIN too short to hash, needs --reset`);
                    continue;
                }
                await Model.updateOne({ _id: a._id, pin: a.pin }, { pin: hashPin(a.pin) });
                done++;
            }
            console.log(`  ✅ hashed ${done}`);
        }
    }
}

main()
    .catch(err => { console.error('❌', err.message); process.exitCode = 1; })
    .finally(() => mongoose.disconnect());
