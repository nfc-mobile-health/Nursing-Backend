/**
 * End-to-end route checks: boots server.js against an in-memory MongoDB and a
 * throwaway CA, then asserts who gets a private key and who doesn't.
 * Run: npm run test:routes
 */
const { spawn } = require('child_process');
const path = require('path');
const forge = require('node-forge');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MAX_FAILS } = require('../services/pinAuth');

let failures = 0;
function check(name, cond) {
    if (!cond) failures++;
    console.log(`  ${cond ? '✅' : '❌'} ${name}`);
}

function makeCA() {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01';
    cert.validity.notBefore = new Date();
    cert.validity.notAfter = new Date(Date.now() + 86400e3);
    const attrs = [{ name: 'commonName', value: 'Test-CA' }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([{ name: 'basicConstraints', cA: true }]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    return { key: forge.pki.privateKeyToPem(keys.privateKey), cert: forge.pki.certificateToPem(cert) };
}

function startServer(env) {
    const proc = spawn('node', ['server.js'], {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'inherit']
    });
    return new Promise((resolve, reject) => {
        let out = '';
        proc.stdout.on('data', d => {
            out += d;
            if (out.includes('Server running') && out.includes('MongoDB connected')) resolve(proc);
        });
        proc.on('exit', code => reject(new Error(`server exited (${code}):\n${out}`)));
    });
}

async function main() {
    const mongod = await MongoMemoryServer.create();
    const uri = mongod.getUri() + 'routes_test';
    const ca = makeCA();
    const port = 40000 + Math.floor(Math.random() * 10000);
    const server = await startServer({ PORT: port, MONGODB_URI: uri, CA_PRIVATE_KEY_PEM: ca.key, CA_CERT_PEM: ca.cert });

    const api = async (method, url, body, headers = {}) => {
        const res = await fetch(`http://127.0.0.1:${port}${url}`, {
            method,
            headers: { 'content-type': 'application/json', ...headers },
            body: body && JSON.stringify(body)
        });
        return { status: res.status, json: await res.json().catch(() => ({})) }; // Express 404/413 pages are HTML
    };
    const key = r => r.json.credentials?.privateKey;
    await mongoose.connect(uri);

    try {
        console.log('Nurse register / login / GET');
        const nurse = { nurseId: 'N1', name: 'n', pointOfCare: 'hospital' };
        let r = await api('POST', '/api/nurses/register', nurse);
        check('register without PIN -> 400', r.status === 400);
        r = await api('POST', '/api/nurses/register', { ...nurse, pin: '4829' });
        const nurseKey = key(r);
        check('register new -> 201 with private key', r.status === 201 && !!nurseKey);
        r = await api('POST', '/api/nurses/register', nurse);
        check('re-register without PIN -> 400, no key', r.status === 400 && !key(r));
        r = await api('POST', '/api/nurses/register', { ...nurse, pin: '0000' });
        check('re-register wrong PIN -> 401, no key', r.status === 401 && !key(r));
        r = await api('POST', '/api/nurses/register', { ...nurse, pin: '4829' });
        check('re-register right PIN -> 200, same key', r.status === 200 && key(r) === nurseKey);
        r = await api('POST', '/api/nurses/login', { nurseId: 'N1' });
        check('login without PIN -> 401', r.status === 401 && !key(r));
        r = await api('POST', '/api/nurses/login', { nurseId: 'N1', pin: '0000' });
        check('login wrong PIN -> 401, no key', r.status === 401 && !key(r));
        r = await api('GET', '/api/nurses/N1?pin=4829');
        check('GET with ?pin= is ignored -> 401', r.status === 401 && !key(r));
        r = await api('GET', '/api/nurses/N1', null, { 'x-pin': '4829' });
        check('GET with x-pin -> 200 with key', r.status === 200 && key(r) === nurseKey);
        check('response hides pin and lockout fields',
            !('pin' in r.json.nurse) && !('failedPins' in r.json.nurse) && !('lockedUntil' in r.json.nurse));

        console.log('\nPatient register / login / GET');
        const patient = { patientId: 'P1', name: 'p' };
        r = await api('POST', '/api/patients/register', { ...patient, pin: '1357' });
        const patientKey = key(r);
        check('register new -> 201 with private key', r.status === 201 && !!patientKey);
        r = await api('POST', '/api/patients/register', patient);
        check('re-register without PIN -> 400, no key (finding 1)', r.status === 400 && !key(r));
        r = await api('POST', '/api/patients/register', { ...patient, pin: '0000' });
        check('re-register wrong PIN -> 401, no key', r.status === 401 && !key(r));
        r = await api('POST', '/api/patients/login', { patientId: 'P1', pin: '1357' });
        check('login right PIN -> 200 with key', r.status === 200 && key(r) === patientKey);
        r = await api('GET', '/api/patients/P1', null, { 'x-pin': '0000' });
        check('GET wrong x-pin -> 401, no key', r.status === 401 && !key(r));
        r = await api('GET', '/api/patients/P1?pin=1357');
        check('GET with ?pin= gives no key', !key(r));

        console.log('\nCredentials rotate / revoke');
        const Credential = require('../models/Credential');
        r = await api('POST', '/api/credentials/rotate', { ownerId: 'N1' });
        check('rotate without PIN -> 401, no key (finding 2)', r.status === 401 && !key(r));
        r = await api('POST', '/api/credentials/rotate', { ownerId: 'GHOST', role: 'patient' }, { 'x-pin': '1234' });
        check('rotate unregistered ID -> 404', r.status === 404 && !key(r));
        r = await api('POST', '/api/credentials/rotate', { ownerId: 'N1', role: 'patient' }, { 'x-pin': '1357' });
        check("rotate nurse's ID with a patient PIN and role -> 401", r.status === 401 && !key(r));
        r = await api('POST', '/api/credentials/rotate', { ownerId: 'N1', role: '__proto__' }, { 'x-pin': '4829' });
        check('odd role string still uses stored role -> 200', r.status === 200);
        r = await api('POST', '/api/credentials/rotate', { ownerId: 'N1' }, { 'x-pin': '4829' });
        const rotatedKey = key(r);
        check('rotate with PIN -> 200, new key', r.status === 200 && rotatedKey && rotatedKey !== nurseKey);
        r = await api('POST', '/api/nurses/login', { nurseId: 'N1', pin: '4829' });
        check('login returns rotated key', key(r) === rotatedKey);
        r = await api('POST', '/api/credentials/rotate', { ownerId: 'GHOST2', role: 'x' }, { 'x-pin': '1234' });
        check('unknown role -> 400', r.status === 400);

        r = await api('POST', '/api/credentials/revoke', { ownerId: 'P1' });
        check('revoke without PIN -> 401', r.status === 401);
        r = await api('POST', '/api/credentials/revoke', { ownerId: 'P1' }, { 'x-pin': '0000' });
        check('revoke wrong PIN -> 401', r.status === 401);
        r = await api('POST', '/api/patients/login', { patientId: 'P1', pin: '1357' });
        check('credential still usable after failed revokes', !!key(r));
        r = await api('POST', '/api/credentials/revoke', { ownerId: 'P1' }, { 'x-pin': '1357' });
        check('revoke with PIN -> 200', r.status === 200);
        r = await api('POST', '/api/patients/login', { patientId: 'P1', pin: '1357' });
        check('login after revoke -> no key', r.status === 200 && !key(r));

        console.log('\nSame ID in both roles');
        r = await api('POST', '/api/patients/register', { patientId: 'N1', name: 'imposter', pin: '9999' });
        check("patient registering a nurse's ID gets no key", !key(r));
        r = await api('POST', '/api/patients/login', { patientId: 'N1', pin: '9999' });
        check("...and can't log in to the nurse's key", !key(r));
        check("nurse's credential untouched", (await Credential.findOne({ ownerId: 'N1' }))?.role === 'nurse');

        console.log('\nRecords upload and reads');
        const Record = require('../models/Record');
        r = await api('POST', '/api/patients/register', { patientId: 'P2', name: 'p2', pin: '2468' });
        const p2Key = key(r);
        const visit = { patientId: 'P2', nurseId: 'N1', date: '2026-11-25', time: '10:00', bp: '120/80', obs: 'ok' };
        const nurseAuth = { 'x-nurse-id': 'N1', 'x-pin': '4829' };
        r = await api('POST', '/api/records', visit);
        check('upload without PIN -> 401 (finding 4)', r.status === 401);
        r = await api('POST', '/api/records', { ...visit, nurseId: 'NOBODY' }, { 'x-pin': '4829' });
        check('upload as unknown nurse -> 401', r.status === 401);
        r = await api('POST', '/api/records', visit, { 'x-pin': '0000' });
        check('upload wrong PIN -> 401', r.status === 401);
        check('nothing stored by rejected uploads', (await Record.countDocuments()) === 0);
        r = await api('POST', '/api/records', visit, { 'x-pin': '4829' });
        check('upload with nurse PIN -> 201', r.status === 201);

        for (const url of ['/api/records/P2', '/api/records/P2/latest', '/api/patients/P2']) {
            r = await api('GET', url);
            check(`${url} without PIN -> 401 (finding 3)`, r.status === 401 && !r.json.records && !r.json.record && !r.json.patient);
            r = await api('GET', url, null, { 'x-pin': '0000' });
            check(`${url} wrong patient PIN -> 401`, r.status === 401);
            r = await api('GET', url, null, { 'x-nurse-id': 'N1', 'x-pin': '2468' });
            check(`${url} nurse ID with patient's PIN -> 401`, r.status === 401);
            r = await api('GET', url, null, { 'x-nurse-id': 'GHOST', 'x-pin': '4829' });
            check(`${url} unknown nurse -> 401`, r.status === 401);
            r = await api('GET', url, null, { 'x-pin': '2468' });
            check(`${url} patient PIN -> 200`, r.status === 200);
            r = await api('GET', url, null, nurseAuth);
            check(`${url} nurse PIN -> 200`, r.status === 200);
        }
        r = await api('GET', '/api/records/P2', null, nurseAuth);
        check('nurse sees the uploaded visit', r.json.count === 1 && r.json.records[0].bp === '120/80');
        const firstId = r.json.records[0]._id;

        console.log('\nRecords: retries, validation, visit order');
        r = await api('POST', '/api/records', visit, { 'x-pin': '4829' });
        check('same visit again -> 200 already stored, same id (finding 8)', r.status === 200 && String(r.json.recordId) === String(firstId));
        check('still one record', (await Record.countDocuments({ patientId: 'P2' })) === 1);
        r = await api('POST', '/api/records', { ...visit, time: undefined }, { 'x-pin': '4829' });
        check('missing time -> 400', r.status === 400);
        r = await api('POST', '/api/records', { ...visit, date: '25/11/2026' }, { 'x-pin': '4829' });
        check('bad date format -> 400 naming the field', r.status === 400 && r.json.message.includes('date'));
        r = await api('POST', '/api/records', { ...visit, time: '11:00', hr: 'abc' }, { 'x-pin': '4829' });
        check('non-numeric hr -> 400 naming the field', r.status === 400 && r.json.message.includes('hr'));
        // Late upload: an older visit arrives after the newer one (offline CAD batch).
        r = await api('POST', '/api/records', { ...visit, date: '2026-11-24', time: '09:00', bp: '140/90' }, { 'x-pin': '4829' });
        check('older visit uploaded late -> 201', r.status === 201);
        r = await api('GET', '/api/records/P2/latest', null, nurseAuth);
        check('/latest is the newest visit, not the last upload (finding 7)', r.json.record?.bp === '120/80');
        r = await api('GET', '/api/records/P2', null, nurseAuth);
        check('list is newest visit first', r.json.records.map(x => x.date).join() === '2026-11-25,2026-11-24');

        r = await api('GET', '/api/patients/P2', null, nurseAuth);
        check('patient details[] built from records, newest first (finding 12)',
            r.json.patient?.details?.length === 2 && r.json.patient.details[0].bp === '120/80' && !('obs' in r.json.patient.details[0]));
        await mongoose.connection.collection('patients').updateOne({ patientId: 'P2' }, { $set: { certId: 'old', details: ['x'] } });
        r = await api('POST', '/api/patients/login', { patientId: 'P2', pin: '2468' });
        check('legacy certId/details on old docs are not returned', !('certId' in r.json.patient) && r.json.patient.details.length === 2);

        r = await api('GET', '/api/patients/P2', null, nurseAuth);
        check('nurse gets patient profile but NOT the private key', r.json.patient?.patientId === 'P2' && !key(r));
        r = await api('GET', '/api/patients/P2', null, { 'x-pin': '2468' });
        check('patient GET with own PIN -> own key', key(r) === p2Key);
        r = await api('GET', '/api/records/UNREGISTERED', null, { 'x-pin': '1234' });
        check('records of unregistered patient via patient PIN -> 404', r.status === 404);

        console.log('\nConcurrent registration (finding 9)');
        const reg = { nurseId: 'N9', name: 'n9', pointOfCare: 'hospital', pin: '5555' };
        let burst = await Promise.all(Array.from({ length: 5 }, () => api('POST', '/api/nurses/register', reg)));
        check('5 parallel first registers all succeed', burst.every(x => x.status === 201 || x.status === 200));
        check('exactly one 201', burst.filter(x => x.status === 201).length === 1);
        check('all got the same private key', new Set(burst.map(key)).size === 1 && !!key(burst[0]));
        r = await api('POST', '/api/nurses/login', { nurseId: 'N9', pin: '5555' });
        check('server holds that same key', key(r) === key(burst[0]));

        await Credential.updateOne({ ownerId: 'N9' }, { expiresAt: new Date(Date.now() - 1000) });
        burst = await Promise.all(Array.from({ length: 5 }, () => api('POST', '/api/nurses/register', reg)));
        check('5 parallel re-registers on an expired key: one new key for all',
            new Set(burst.map(key)).size === 1 && !!key(burst[0]) && key(burst[0]) !== key(r));
        r = await api('POST', '/api/nurses/login', { nurseId: 'N9', pin: '5555' });
        check('server holds that new key', key(r) === key(burst[0]));

        burst = await Promise.all(Array.from({ length: 5 }, () =>
            api('POST', '/api/patients/register', { patientId: 'P9', name: 'p9', pin: '6666' })));
        check('5 parallel patient first registers: one 201, one key',
            burst.filter(x => x.status === 201).length === 1 && burst.every(x => x.status < 300)
            && new Set(burst.map(key)).size === 1 && !!key(burst[0]));
        burst = await Promise.all(Array.from({ length: 3 }, () =>
            api('POST', '/api/patients/register', { patientId: 'P10', name: 'p10', pin: '6666' })));
        const wrong = await api('POST', '/api/patients/register', { patientId: 'P10', name: 'p10', pin: '0000' });
        check('wrong PIN after a parallel create still -> 401, no key', wrong.status === 401 && !key(wrong));

        console.log('\nLegacy account without PIN');
        await mongoose.connection.collection('nurses').insertOne({ nurseId: 'N0', name: 'old', pointOfCare: 'hospital', pin: null });
        r = await api('POST', '/api/nurses/login', { nurseId: 'N0', pin: '1111' });
        check('login -> 403, PIN not claimed', r.status === 403);
        r = await api('POST', '/api/nurses/register', { nurseId: 'N0', name: 'x', pointOfCare: 'hospital', pin: '1111' });
        check('re-register -> 403, no key', r.status === 403 && !key(r));
        r = await api('GET', '/api/nurses/N0', null, { 'x-pin': '1' });
        check('GET with short PIN -> 403, no key (finding 6)', r.status === 403 && !key(r));
        check('PIN still unset in DB', (await mongoose.connection.collection('nurses').findOne({ nurseId: 'N0' })).pin === null);

        console.log('\nQuery operators in body IDs');
        r = await api('POST', '/api/nurses/login', { nurseId: { $gt: '' }, pin: '4829' });
        check('login with nurseId {$gt:""} -> 400, no account matched', r.status === 400 && !key(r));
        r = await api('POST', '/api/patients/login', { patientId: { $ne: null }, pin: '1357' });
        check('login with patientId {$ne:null} -> 400', r.status === 400 && !key(r));
        r = await api('POST', '/api/records', { ...visit, nurseId: { $gt: '' }, time: '12:00' }, { 'x-pin': '4829' });
        check('upload with nurseId {$gt:""} -> 400', r.status === 400);
        r = await api('POST', '/api/credentials/rotate', { ownerId: { $gt: '' } }, { 'x-pin': '4829' });
        check('rotate with ownerId {$gt:""} -> 400', r.status === 400 && !key(r));
        r = await api('POST', '/api/nurses/login', { nurseId: ['N1'], pin: '4829' });
        check('array ID -> 400', r.status === 400);

        console.log('\nCleanup checks');
        r = await api('POST', '/api/reports', { deviceId: 'd', date: 'x', fileName: 'f', content: 'c' });
        check('legacy /api/reports is gone', r.status === 404);
        const big = await fetch(`http://127.0.0.1:${port}/api/nurses/login`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ nurseId: 'N1', pin: 'x'.repeat(200 * 1024) })
        });
        check('200 kB body -> 413 JSON (default 100 kB limit)', big.status === 413 && (await big.json()).success === false);
        const bad = await fetch(`http://127.0.0.1:${port}/api/nurses/login`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"nurseId":'
        });
        const badText = await bad.text();
        check('malformed JSON -> 400 JSON, no stack trace', bad.status === 400 && !badText.includes('node_modules') && JSON.parse(badText).success === false);
        const serials = await Credential.find({}, { serialNumber: 1 });
        check('cert serials are 00 + 32 random hex', serials.length > 0 && serials.every(c => /^00[0-9a-f]{32}$/.test(c.serialNumber)));

        console.log('\nLockout');
        for (let i = 0; i < MAX_FAILS; i++) await api('POST', '/api/nurses/login', { nurseId: 'N1', pin: '0000' });
        r = await api('POST', '/api/nurses/login', { nurseId: 'N1', pin: '4829' });
        check(`right PIN after ${MAX_FAILS} misses -> 429, no key`, r.status === 429 && !key(r));
    } finally {
        server.kill();
        await mongoose.disconnect();
        await mongod.stop();
    }

    console.log(failures ? `\n💥 ${failures} FAILED` : '\n🎉 ALL ROUTE TESTS PASSED');
    process.exit(failures ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
