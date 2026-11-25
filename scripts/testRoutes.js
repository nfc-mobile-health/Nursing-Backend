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
        return { status: res.status, json: await res.json() };
    };
    const key = r => r.json.credentials?.privateKey;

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

        console.log('\nLegacy account without PIN');
        await mongoose.connect(uri);
        await mongoose.connection.collection('nurses').insertOne({ nurseId: 'N0', name: 'old', pointOfCare: 'hospital', pin: null });
        r = await api('POST', '/api/nurses/login', { nurseId: 'N0', pin: '1111' });
        check('login -> 403, PIN not claimed', r.status === 403);
        r = await api('POST', '/api/nurses/register', { nurseId: 'N0', name: 'x', pointOfCare: 'hospital', pin: '1111' });
        check('re-register -> 403, no key', r.status === 403 && !key(r));
        r = await api('GET', '/api/nurses/N0', null, { 'x-pin': '1' });
        check('GET with short PIN -> 403, no key (finding 6)', r.status === 403 && !key(r));
        check('PIN still unset in DB', (await mongoose.connection.collection('nurses').findOne({ nurseId: 'N0' })).pin === null);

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
