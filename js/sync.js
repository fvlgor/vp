// VoicePulse Sync & Persistence Engine - Version 0018
import { firebaseConfig, APP_CONSTANTS } from './config.js';
import { hashStringSHA256 } from './crypto.js';

let firestoreDb = null;
let isCloudActive = false;
let lastCloudWriteTs = 0;
const bc = new BroadcastChannel('voicepulse_e2ee_matrix_prod_v1');

async function ensureFirestoreConnected() {
    if (isCloudActive && firestoreDb) return firestoreDb;
    const isPlaceholder = !firebaseConfig.apiKey || firebaseConfig.apiKey === "YOUR_API_KEY";
    if (isPlaceholder) return null;

    try {
        const { initializeApp, getApps } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js");
        const { getAuth, signInAnonymously } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js");
        const { getFirestore } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");

        const app = getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig);
        const auth = getAuth(app);
        if (!auth.currentUser) {
            await signInAnonymously(auth);
        }
        firestoreDb = getFirestore(app);
        isCloudActive = true;
        return firestoreDb;
    } catch (err) {
        console.warn("Firestore connection unavailable:", err);
        return null;
    }
}

export async function initSyncEngine(onEventCallback) {
    bc.onmessage = (ev) => onEventCallback(ev.data);
    const statusEl = document.getElementById('sync-mode-indicator');
    const db = await ensureFirestoreConnected();

    if (db) {
        try {
            const { collection, onSnapshot, query, orderBy, limit } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
            if (statusEl) statusEl.textContent = "Cloud E2EE Relay Connected (Spark Free Tier)";

            purgeExpiredCloudRecords();
            setInterval(purgeExpiredCloudRecords, 15 * 60 * 1000);

            const q = query(collection(db, "vp_events"), orderBy("ts", "desc"), limit(20));
            let initialLoad = true;
            onSnapshot(q, (snapshot) => {
                if (initialLoad) {
                    initialLoad = false;
                    return;
                }
                snapshot.docChanges().forEach(change => {
                    if (change.type === "added") {
                        const data = change.doc.data();
                        if (data.expiresAtMs && Date.now() > data.expiresAtMs) return;
                        onEventCallback(data.payload);
                    }
                });
            });

            onSnapshot(collection(db, "vp_accounts"), (snapshot) => {
                const reg = getLocalAccountsRegistry();
                let changed = false;
                snapshot.docChanges().forEach(change => {
                    const key = change.doc.id;
                    if (change.type === "removed") {
                        if (reg[key]) {
                            delete reg[key];
                            changed = true;
                        }
                    } else {
                        const d = change.doc.data();
                        reg[key] = {
                            handle: d.handle || key,
                            passwordHash: d.passwordHash,
                            isAdmin: Boolean(d.isAdmin),
                            status: d.status || 'pending',
                            createdAt: d.createdAt || Date.now()
                        };
                        changed = true;
                    }
                });
                if (changed) {
                    saveLocalAccountsRegistry(reg);
                    onEventCallback({ type: 'ACCOUNTS_SYNCED' });
                }
            });
            return;
        } catch (err) {
            console.warn("Firestore snapshot setup error:", err);
        }
    }

    if (statusEl) statusEl.textContent = "Local Multi-Tab Sync Ready";
}

export async function purgeExpiredCloudRecords() {
    const db = await ensureFirestoreConnected();
    if (!db) return;
    try {
        const { collection, query, where, getDocs, deleteDoc, orderBy, limit } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
        const now = Date.now();

        const expiredEventsQuery = query(
            collection(db, "vp_events"),
            where("expiresAtMs", "<=", now),
            limit(50)
        );
        const eventSnaps = await getDocs(expiredEventsQuery);
        eventSnaps.forEach(docSnap => {
            deleteDoc(docSnap.ref).catch(() => {});
        });

        const recentQuery = query(collection(db, "vp_events"), orderBy("ts", "desc"), limit(100));
        const allRecent = await getDocs(recentQuery);
        if (allRecent.size > APP_CONSTANTS.MAX_CLOUD_EVENTS_CAP) {
            let idx = 0;
            allRecent.forEach(docSnap => {
                if (idx >= APP_CONSTANTS.MAX_CLOUD_EVENTS_CAP) {
                    deleteDoc(docSnap.ref).catch(() => {});
                }
                idx++;
            });
        }

        const sixMonthsCutoff = now - APP_CONSTANTS.CHANNEL_INACTIVITY_MS;
        const inactiveChannelsQuery = query(
            collection(db, "vp_channels"),
            where("lastActive", "<=", sixMonthsCutoff),
            limit(25)
        );
        const chanSnaps = await getDocs(inactiveChannelsQuery);
        chanSnaps.forEach(docSnap => {
            deleteDoc(docSnap.ref).catch(() => {});
        });
    } catch (e) {}
}

export async function getCloudCollectionCounts(localFallbackCounts = null) {
    const db = await ensureFirestoreConnected();
    if (!db) {
        return localFallbackCounts || { mode: 'Local Mode', events: 0, accounts: Object.keys(getLocalAccountsRegistry()).length, channels: 1 };
    }
    try {
        const { collection, getCountFromServer, getDocs } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
        try {
            const [evSnap, accSnap, chSnap] = await Promise.all([
                getCountFromServer(collection(db, "vp_events")),
                getCountFromServer(collection(db, "vp_accounts")),
                getCountFromServer(collection(db, "vp_channels"))
            ]);
            return {
                mode: 'Cloud Firestore',
                events: evSnap.data().count,
                accounts: accSnap.data().count,
                channels: chSnap.data().count
            };
        } catch (aggErr) {
            const [evDocs, accDocs, chDocs] = await Promise.all([
                getDocs(collection(db, "vp_events")),
                getDocs(collection(db, "vp_accounts")),
                getDocs(collection(db, "vp_channels"))
            ]);
            return {
                mode: 'Cloud Firestore',
                events: evDocs.size,
                accounts: accDocs.size,
                channels: chDocs.size
            };
        }
    } catch (e) {
        return localFallbackCounts || { mode: 'Local Fallback', events: 0, accounts: Object.keys(getLocalAccountsRegistry()).length, channels: 1 };
    }
}

export async function broadcastEvent(payload) {
    bc.postMessage(payload);

    const ephemeralTypes = ['PRESENCE', 'USER_LEAVE', 'PTT_STATE', 'ACCOUNT_PENDING_APPROVAL', 'ACCOUNTS_SYNCED'];
    if (ephemeralTypes.includes(payload.type)) return;

    const db = await ensureFirestoreConnected();
    if (db) {
        const now = Date.now();
        if (now - lastCloudWriteTs < 350 && payload.type !== 'DELETE_MESSAGE') return;
        lastCloudWriteTs = now;

        try {
            const { collection, addDoc, doc, setDoc, deleteDoc, query, orderBy, limit, getDocs } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");

            const ttlHours = (payload.message && payload.message.ttl)
                ? Math.min(payload.message.ttl, APP_CONSTANTS.MAX_MESSAGE_TTL_HOURS)
                : APP_CONSTANTS.MAX_MESSAGE_TTL_HOURS;
            const expiresAtMs = now + (ttlHours * 3600 * 1000);

            await addDoc(collection(db, "vp_events"), {
                payload,
                ts: now,
                expiresAtMs
            });

            const capQuery = query(collection(db, "vp_events"), orderBy("ts", "desc"), limit(APP_CONSTANTS.MAX_CLOUD_EVENTS_CAP + 10));
            const capSnap = await getDocs(capQuery);
            if (capSnap.size > APP_CONSTANTS.MAX_CLOUD_EVENTS_CAP) {
                let count = 0;
                capSnap.forEach(d => {
                    if (count >= APP_CONSTANTS.MAX_CLOUD_EVENTS_CAP) {
                        deleteDoc(d.ref).catch(() => {});
                    }
                    count++;
                });
            }

            if (payload.type === 'CHANNEL_CREATED' && payload.room) {
                await setDoc(doc(db, "vp_channels", payload.room.id), {
                    ...payload.room,
                    lastActive: now
                });
            } else if (payload.type === 'CHAT_MESSAGE' && payload.roomId && payload.roomId !== 'public-lobby') {
                await setDoc(doc(db, "vp_channels", payload.roomId), {
                    lastActive: now
                }, { merge: true });
            } else if (payload.type === 'CHANNEL_DELETED' && payload.roomId) {
                await deleteDoc(doc(db, "vp_channels", payload.roomId));
            }
        } catch (e) {}
    }
}

export function getLocalAccountsRegistry() {
    return JSON.parse(localStorage.getItem('vp_accounts_v1') || '{}');
}

export function saveLocalAccountsRegistry(reg) {
    localStorage.setItem('vp_accounts_v1', JSON.stringify(reg));
}

export async function updateUserPassword(username, currentPlaintext, newPlaintext) {
    const key = username.trim().toLowerCase();
    const userHash = await hashStringSHA256(key + "_vp_user_salt");
    const currentHash = await hashStringSHA256(currentPlaintext + "_vp_salt");
    const newHash = await hashStringSHA256(newPlaintext + "_vp_salt");

    const isAdminUser = (key === APP_CONSTANTS.ADMIN_USERNAME)
        || (APP_CONSTANTS.ADMIN_USER_HASH && userHash === APP_CONSTANTS.ADMIN_USER_HASH);

    if (isAdminUser) {
        const expectedPassHash = APP_CONSTANTS.ADMIN_PASS_HASH
            || await hashStringSHA256((APP_CONSTANTS.ADMIN_DEFAULT_PASS || 'adminpass') + "_vp_salt");
        if (currentHash !== expectedPassHash && currentPlaintext !== APP_CONSTANTS.ADMIN_DEFAULT_PASS) {
            return { ok: false, error: "Current password is incorrect." };
        }
        APP_CONSTANTS.ADMIN_PASS_HASH = newHash;
        const reg = getLocalAccountsRegistry();
        reg[key] = { handle: username.trim(), passwordHash: newHash, isAdmin: true, status: 'approved', createdAt: Date.now() };
        saveLocalAccountsRegistry(reg);
        return { ok: true };
    }

    const registry = getLocalAccountsRegistry();
    if (!registry[key] || registry[key].passwordHash !== currentHash) {
        return { ok: false, error: "Current password is incorrect." };
    }

    registry[key].passwordHash = newHash;
    saveLocalAccountsRegistry(registry);

    const db = await ensureFirestoreConnected();
    if (db) {
        try {
            const { doc, updateDoc } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
            await updateDoc(doc(db, "vp_accounts", key), { passwordHash: newHash });
        } catch (e) {}
    }

    return { ok: true };
}

export async function setAccountApprovalStatus(handleKey, status) {
    const key = handleKey.trim().toLowerCase();
    const reg = getLocalAccountsRegistry();
    if (reg[key]) {
        if (status === 'rejected') {
            delete reg[key];
        } else {
            reg[key].status = status;
        }
        saveLocalAccountsRegistry(reg);
    }

    const db = await ensureFirestoreConnected();
    if (db) {
        try {
            const { doc, updateDoc, deleteDoc } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
            const ref = doc(db, "vp_accounts", key);
            if (status === 'rejected') {
                await deleteDoc(ref);
            } else {
                await updateDoc(ref, { status });
            }
        } catch (e) {}
    }

    await broadcastEvent({
        type: 'ADMIN_ACTION',
        action: 'ACCOUNT_STATUS_UPDATED',
        handleKey: key,
        status: status
    });
}

export async function resetAllAccountApprovals() {
    const reg = getLocalAccountsRegistry();
    const keys = Object.keys(reg);
    keys.forEach(k => {
        if (!reg[k].isAdmin) {
            reg[k].status = 'pending';
        }
    });
    saveLocalAccountsRegistry(reg);

    const db = await ensureFirestoreConnected();
    if (db) {
        try {
            const { collection, getDocs, updateDoc } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
            const snap = await getDocs(collection(db, "vp_accounts"));
            const updates = [];
            snap.forEach(d => {
                if (!d.data().isAdmin) {
                    updates.push(updateDoc(d.ref, { status: 'pending' }).catch(() => {}));
                }
            });
            await Promise.all(updates);
        } catch (e) {}
    }

    await broadcastEvent({
        type: 'ADMIN_ACTION',
        action: 'RESET_ALL_APPROVALS'
    });
}

export async function verifyOrRegisterAccount(username, plaintextPassword, approvalMode = 'manual', mode = 'register') {
    const key = username.trim().toLowerCase();
    const userHash = await hashStringSHA256(key + "_vp_user_salt");
    const passHash = await hashStringSHA256(plaintextPassword + "_vp_salt");

    const isAdminUser = (key === APP_CONSTANTS.ADMIN_USERNAME)
        || (APP_CONSTANTS.ADMIN_USER_HASH && userHash === APP_CONSTANTS.ADMIN_USER_HASH);

    if (isAdminUser) {
        const validDefaultPass = plaintextPassword === (APP_CONSTANTS.ADMIN_DEFAULT_PASS || 'adminpass');
        const validHashedPass = APP_CONSTANTS.ADMIN_PASS_HASH && (passHash === APP_CONSTANTS.ADMIN_PASS_HASH);
        if (!validDefaultPass && !validHashedPass) {
            console.warn("[VP Auth] Admin authentication rejected: credential mismatch.");
            return { ok: false, error: "Invalid credentials." };
        }
        console.info("[VP Auth] Admin authentication verified; bypassing approval queue.");
        return { ok: true, isAdmin: true };
    }

    const registry = getLocalAccountsRegistry();
    const db = await ensureFirestoreConnected();

    if (db) {
        try {
            const { doc, getDoc, setDoc } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
            const ref = doc(db, "vp_accounts", key);
            const snap = await getDoc(ref);
            if (snap.exists()) {
                const data = snap.data();
                // Deny creating a new account with an already-existent name
                if (mode === 'register') {
                    return { ok: false, error: `Handle "${username.trim()}" already exists. Choose a different random name or log in.` };
                }
                if (data.passwordHash !== passHash) {
                    return { ok: false, error: "Passphrase mismatch for existing handle." };
                }
                const effectiveStatus = data.status || (registry[key] && registry[key].status) || 'pending';
                if (effectiveStatus !== 'approved') {
                    return { ok: false, pending: true, handle: username.trim() };
                }
                return { ok: true, isAdmin: Boolean(data.isAdmin) };
            } else if (registry[key] && mode === 'register') {
                return { ok: false, error: `Handle "${username.trim()}" already exists. Generate another random name.` };
            } else {
                const initialStatus = approvalMode === 'auto' ? 'approved' : 'pending';
                const accountRecord = {
                    handle: username.trim(),
                    passwordHash: passHash,
                    isAdmin: false,
                    status: initialStatus,
                    createdAt: Date.now()
                };
                await setDoc(ref, accountRecord);
                registry[key] = accountRecord;
                saveLocalAccountsRegistry(registry);

                if (initialStatus !== 'approved') {
                    bc.postMessage({ type: 'ACCOUNT_PENDING_APPROVAL', account: { key, ...accountRecord } });
                    return { ok: false, pending: true, handle: username.trim() };
                }
                return { ok: true, isAdmin: false };
            }
        } catch (e) {}
    }

    if (registry[key]) {
        if (mode === 'register') {
            return { ok: false, error: `Handle "${username.trim()}" already exists. Generate another random name.` };
        }
        if (registry[key].passwordHash !== passHash) {
            return { ok: false, error: "Passphrase mismatch for existing handle." };
        }
        if (registry[key].status !== 'approved') {
            return { ok: false, pending: true, handle: username.trim() };
        }
        return { ok: true, isAdmin: Boolean(registry[key].isAdmin) };
    } else {
        const initialStatus = approvalMode === 'auto' ? 'approved' : 'pending';
        const accountRecord = {
            handle: username.trim(),
            passwordHash: passHash,
            isAdmin: false,
            status: initialStatus,
            createdAt: Date.now()
        };
        registry[key] = accountRecord;
        saveLocalAccountsRegistry(registry);

        if (initialStatus !== 'approved') {
            bc.postMessage({ type: 'ACCOUNT_PENDING_APPROVAL', account: { key, ...accountRecord } });
            return { ok: false, pending: true, handle: username.trim() };
        }
        return { ok: true, isAdmin: false };
    }
}
