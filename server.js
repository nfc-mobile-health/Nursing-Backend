const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
require('dotenv').config();

const { isCaAvailable } = require('./services/credentialService');

const app = express();
const PORT = process.env.PORT || 3000;

// Warn early if the CA is missing — credential issuance will fail without it.
// (Registration still creates users; the response just carries a credentialError.)
if (!isCaAvailable()) {
    console.warn('⚠️  CA not found. Run `npm run generate-ca` (dev) or set ' +
        'CA_PRIVATE_KEY_PEM / CA_CERT_PEM (prod). Credential issuance is disabled until then.');
} else {
    console.log('🔐 CA loaded — credential issuance enabled.');
}

app.use(cors());
app.use(express.json());
// Body fields go straight into Mongo filters, so refuse objects/arrays such as {"$gt": ""}.
// shortcut: top-level values must be plain; allow-list a field here if one ever needs to be a list.
app.use((req, res, next) => {
    if (Object.values(req.body || {}).some(v => v !== null && typeof v === 'object')) {
        return res.status(400).json({ success: false, message: 'Body fields must be plain values' });
    }
    next();
});

// MongoDB connection
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/nursing_reports')
    .then(() => console.log('✅ MongoDB connected'))
    .catch(err => {
        console.error('❌ MongoDB connection error:', err);
        process.exit(1);
    });

app.use('/api/nurses',       require('./routes/nurses'));
app.use('/api/patients',     require('./routes/patients'));
app.use('/api/records',      require('./routes/records'));
app.use('/api/credentials',  require('./routes/credentials'));

// Health check
app.get('/health', (req, res) => {
    res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

// Bad JSON / oversized bodies: short JSON reply instead of Express's HTML page (which includes a stack trace outside production).
app.use((err, req, res, next) => {
    if (!err.expose) console.error('[SERVER]', err);
    res.status(err.status || 500).json({ success: false, message: err.expose ? err.message : 'Server error' });
});

app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
    console.log('\nEndpoints:');
    console.log(`  POST  /api/nurses/register`);
    console.log(`  GET   /api/nurses/:nurseId`);
    console.log(`  POST  /api/patients/register`);
    console.log(`  GET   /api/patients/:patientId`);
    console.log(`  POST  /api/records`);
    console.log(`  GET   /api/records/:patientId`);
    console.log(`  GET   /api/records/:patientId/latest`);
    console.log(`  POST  /api/credentials/rotate`);
    console.log(`  POST  /api/credentials/revoke`);
    console.log(`  GET   /api/credentials/ca`);
    console.log(`  GET   /api/credentials/verify/:ownerId`);
    console.log(`  GET   /api/credentials/:ownerId`);
    console.log(`  GET   /health`);
});
