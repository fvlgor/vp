// VoicePulse Configuration - Version 0017
export const VERSION = '0017';

export const firebaseConfig = {
    apiKey: "YOUR_API_KEY",
    authDomain: "YOUR_PROJECT_ID.firebaseapp.com",
    projectId: "YOUR_PROJECT_ID",
    storageBucket: "YOUR_PROJECT_ID.appspot.com",
    messagingSenderId: "YOUR_SENDER_ID",
    appId: "YOUR_APP_ID"
};

export const APP_CONSTANTS = {
    VERSION: '0017',
    // Exact SHA-256 of "zero01123_vp_user_salt"
    ADMIN_USER_HASH: '52b7ef6a93ecdc398c3f14fb8661e1d740095679b6f0828070f42d401c90eb46',
    ADMIN_PASS_HASH: '',
    ADMIN_USERNAME: 'zero01123',
    ADMIN_DEFAULT_PASS: 'adminpass',
    MAX_MESSAGE_TTL_HOURS: 72,
    MAX_CLOUD_EVENTS_CAP: 60,
    CHANNEL_INACTIVITY_MS: 180 * 24 * 3600 * 1000, // 6 Months
    AUTOBURN_DELAY_MS: 120000, // 120 Seconds
    ADJECTIVES: ['Swift', 'Cosmic', 'Silent', 'Bold', 'Neon', 'Cyber', 'Shadow', 'Solar', 'Quantum', 'Hyper'],
    NOUNS: ['Falcon', 'Tiger', 'Wizard', 'Ninja', 'Ghost', 'Phoenix', 'Rider', 'Voyager', 'Spark', 'Titan']
};

export function generateRandomName() {
    const adj = APP_CONSTANTS.ADJECTIVES[Math.floor(Math.random() * APP_CONSTANTS.ADJECTIVES.length)];
    const noun = APP_CONSTANTS.NOUNS[Math.floor(Math.random() * APP_CONSTANTS.NOUNS.length)];
    return `${adj}-${noun}-${Math.floor(Math.random() * 899) + 100}`;
}
