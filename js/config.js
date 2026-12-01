export const firebaseConfig = {
    apiKey: "YOUR_API_KEY",
    authDomain: "YOUR_PROJECT_ID.firebaseapp.com",
    projectId: "YOUR_PROJECT_ID",
    storageBucket: "YOUR_PROJECT_ID.appspot.com",
    messagingSenderId: "YOUR_SENDER_ID",
    appId: "YOUR_APP_ID"
};

export const APP_CONSTANTS = {
    // Store salted SHA-256 hashes (or fallback to ADMIN_USERNAME / ADMIN_DEFAULT_PASS if blank)
    ADMIN_USER_HASH: 'c6514b064415f7736e61a99588a41e82516d0c091a512a5e01869b4e38661477',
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
