const mongoose = require('mongoose');

const nurseSchema = new mongoose.Schema({
    nurseId: {
        type: String,
        required: true,
        unique: true,
        trim: true
    },
    name: {
        type: String,
        required: true,
        trim: true
    },
    age: {
        type: Number
    },
    gender: {
        type: String,
        trim: true
    },
    pointOfCare: {
        type: String,
        enum: ['homecare', 'first_responder', 'ambulance', 'hospital'],
        required: true
    },
    contactNo: {
        type: String,
        trim: true
    },
    // Hashed PIN (salt:hash) for nurse login authentication
    pin: {
        type: String,
        default: null
    },
    // Lockout state for checkPin (services/pinAuth.js)
    failedPins: {
        type: Number,
        default: 0
    },
    lockedUntil: {
        type: Date,
        default: null
    }
}, { timestamps: true });

// Never expose the PIN hash or lockout state in JSON responses
nurseSchema.set('toJSON', {
    transform: (doc, ret) => {
        delete ret.pin;
        delete ret.failedPins;
        delete ret.lockedUntil;
        return ret;
    }
});

module.exports = mongoose.model('Nurse', nurseSchema);
