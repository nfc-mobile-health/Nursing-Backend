/**
 * PIN hashing + checkPin lockout, against a throwaway in-memory MongoDB.
 * Run: npm run test:pin
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Nurse = require('../models/Nurse');
const { hashPin, verifyPin, isValidPin, isHashedPin, checkPin, MAX_FAILS } = require('../services/pinAuth');

let failures = 0;
function check(name, cond) {
    if (!cond) failures++;
    console.log(`  ${cond ? '✅' : '❌'} ${name}`);
}

async function main() {
    console.log('Validation and hashing');
    check('4-char PIN valid', isValidPin('1234'));
    check('3-char PIN invalid', !isValidPin('123'));
    check('whitespace PIN invalid', !isValidPin('    '));
    check('number PIN invalid', !isValidPin(1234));

    const stored = hashPin('4829');
    check('hash is salt:scrypt', isHashedPin(stored));
    check('two hashes of one PIN differ (salted)', stored !== hashPin('4829'));
    check('correct PIN verifies', verifyPin('4829', stored));
    check('trimmed PIN verifies', verifyPin(' 4829 ', stored));
    check('wrong PIN fails', !verifyPin('0000', stored));
    check('null PIN fails', !verifyPin(null, stored));
    check('plain-text stored PIN is rejected', !verifyPin('4829', '4829'));
    check('sending the hash itself fails', !verifyPin(stored, stored));

    console.log('\ncheckPin');
    const mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    try {
        const nurse = await Nurse.create({ nurseId: 'N1', name: 'n', pointOfCare: 'hospital', pin: hashPin('4829') });
        const noPin = await Nurse.create({ nurseId: 'N2', name: 'n', pointOfCare: 'hospital' });

        check('missing PIN -> 401', (await checkPin(nurse, undefined))?.status === 401);
        check('account without PIN -> 403, no claim', (await checkPin(noPin, '1234'))?.status === 403
            && (await Nurse.findById(noPin._id)).pin === null);
        check('correct PIN -> null', (await checkPin(nurse, '4829')) === null);
        check('success resets counter', (await Nurse.findById(nurse._id)).failedPins === 0);

        for (let i = 1; i < MAX_FAILS; i++) await checkPin(nurse, '0000');
        check(`miss #${MAX_FAILS} -> 401`, (await checkPin(nurse, '0000'))?.status === 401);
        check('account is now locked', (await Nurse.findById(nurse._id)).lockedUntil > new Date());
        check('correct PIN while locked -> 429', (await checkPin(nurse, '4829'))?.status === 429);

        await Nurse.updateOne({ _id: nurse._id }, { lockedUntil: new Date(Date.now() - 1) });
        check('lock expires -> correct PIN works', (await checkPin(nurse, '4829')) === null);

        await Nurse.updateOne({ _id: nurse._id }, { failedPins: 0, lockedUntil: null });
        const burst = await Promise.all(Array.from({ length: 20 }, () => checkPin(nurse, '0000')));
        check(`20 parallel guesses: at most ${MAX_FAILS} checked`,
            burst.filter(r => r.status === 401).length <= MAX_FAILS);
        check('parallel burst locks the account', (await checkPin(nurse, '4829'))?.status === 429);
    } finally {
        await mongoose.disconnect();
        await mongod.stop();
    }

    console.log(failures ? `\n💥 ${failures} FAILED` : '\n🎉 ALL PIN TESTS PASSED');
    process.exit(failures ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
