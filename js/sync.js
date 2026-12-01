import { firebaseConfig, APP_CONSTANTS } from './config.js';
import { hashStringSHA256 } from './crypto.js';

let firestoreDb = null;
let isCloudActive = false;
let lastCloudWriteTs = 0;
const bc = new BroadcastChannel('voicepulse_e2ee_matrix_prod_v1');

export async function initSyncEngine(onEventCallback) {
    bc.onmessage = (ev) => onEventCallback(ev.data);

    const isPlaceholder = !firebaseConfig.apiKey || firebaseConfig.apiKey === "YOUR_API_KEY";
    const statusEl = document.getElementById('sync-mode-indicator');

    if (!isPlaceholder) {
        try {
            const { initializeApp } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js");
            const { getAuth, signInAnonymously } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js");
            const { getFirestore, collection, onSnapshot, query, orderBy, limit } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");

            const app = initializeApp(firebaseConfig);
            const auth = getAuth(app);
            await signInAnonymously(auth);
            firestoreDb = getFirestore(app);
            isCloudActive = true;

            if (statusEl) statusEl.textContent = "Cloud E2EE Relay Connected (Spark Free Tier)";

            purgeExpiredCloudRecords();
            setInterval(purgeExpiredCloudRecords, 15 * 60 * 1000);

            const q = query(collection(firestoreDb, "vp_events"), orderBy("ts", "desc"), limit(20));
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

            // Real-time listener on vp_accounts for instant Admin Console updates & user approval status changes
            onSnapshot(collection(firestoreDb, "vp_accounts"), (snapshot) => {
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
                            status: d.status || 'approved',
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
            console.warn("Firestore unavailable, using Local BroadcastChannel:", err);
        }
    }

    if (statusEl) statusEl.textContent = "Local Multi-Tab Sync Ready";
}

export async function purgeExpiredCloudRecords() {
    if (!isCloudActive || !firestoreDb) return;
    try {
        const { collection, query, where, getDocs, deleteDoc, orderBy, limit } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
        const now = Date.now();

        // 1. Delete expired events past TTL
        const expiredEventsQuery = query(
            collection(firestoreDb, "vp_events"),
            where("expiresAtMs", "<=", now),
            limit(50)
        );
        const eventSnaps = await getDocs(expiredEventsQuery);
        eventSnaps.forEach(docSnap => {
            deleteDoc(docSnap.ref).catch(() => {});
        });

        // 2. Enforce strict Spark-plan rolling cap (MAX_CLOUD_EVENTS_CAP = 60) to prevent DB bloat
        const recentQuery = query(collection(firestoreDb, "vp_events"), orderBy("ts", "desc"), limit(100));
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

        // 3. Delete inactive custom channels > 6 months
        const sixMonthsCutoff = now - APP_CONSTANTS.CHANNEL_INACTIVITY_MS;
        const inactiveChannelsQuery = query(
            collection(firestoreDb, "vp_channels"),
            where("lastActive", "<=", sixMonthsCutoff),
            limit(25)
        );
        const chanSnaps = await getDocs(inactiveChannelsQuery);
        chanSnaps.forEach(docSnap => {
            deleteDoc(docSnap.ref).catch(() => {});
        });
    } catch (e) {}
}

export async function getCloudCollectionCounts() {
    const localReg = getLocalAccountsRegistry();
    const localAccCount = Object.keys(localReg).length;
    if (!isCloudActive || !firestoreDb) {
        return { mode: 'Local Mode', events: 0, accounts: localAccCount, channels: 1 };
    }
    try {
        const { collection, getDocs } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
        const [evSnap, accSnap, chSnap] = await Promise.all([
            getDocs(collection(firestoreDb, "vp_events")),
            getDocs(collection(firestoreDb, "vp_accounts")),
            getDocs(collection(firestoreDb, "vp_channels"))
        ]);
        return {
            mode: 'Cloud Firestore',
            events: evSnap.size,
            accounts: accSnap.size,
            channels: chSnap.size
        };
    } catch (e) {
        return { mode: 'Local Fallback', events: 0, accounts: localAccCount, channels: 1 };
    }
}

export async function broadcastEvent(payload) {
    bc.postMessage(payload);

    // Strictly block ephemeral heartbeats, key-down states, and account notifications from bloating vp_events
    const ephemeralTypes = ['PRESENCE', 'USER_LEAVE', 'PTT_STATE', 'ACCOUNT_PENDING_APPROVAL', 'ACCOUNTS_SYNCED'];
    if (ephemeralTypes.includes(payload.type)) return;

    if (isCloudActive && firestoreDb) {
        // Rate guard: prevent rapid-fire spam bursts from exceeding Spark free-tier write quota
        const now = Date.now();
        if (now - lastCloudWriteTs < 350 && payload.type !== 'DELETE_MESSAGE') return;
        lastCloudWriteTs = now;

        try {
            const { collection, addDoc, doc, setDoc, deleteDoc, query, orderBy, limit, getDocs } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");

            const ttlHours = (payload.message && payload.message.ttl)
                ? Math.min(payload.message.ttl, APP_CONSTANTS.MAX_MESSAGE_TTL_HOURS)
                : APP_CONSTANTS.MAX_MESSAGE_TTL_HOURS;
            const expiresAtMs = now + (ttlHours * 3600 * 1000);

            await addDoc(collection(firestoreDb, "vp_events"), {
                payload,
                ts: now,
                expiresAtMs
            });

            // Rolling trim: keep vp_events capped at MAX_CLOUD_EVENTS_CAP
            const capQuery = query(collection(firestoreDb, "vp_events"), orderBy("ts", "desc"), limit(APP_CONSTANTS.MAX_CLOUD_EVENTS_CAP + 10));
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
                await setDoc(doc(firestoreDb, "vp_channels", payload.room.id), {
                    ...payload.room,
                    lastActive: now
                });
            } else if (payload.type === 'CHAT_MESSAGE' && payload.roomId && payload.roomId !== 'public-lobby') {
                await setDoc(doc(firestoreDb, "vp_channels", payload.roomId), {
                    lastActive: now
                }, { merge: true });
            } else if (payload.type === 'CHANNEL_DELETED' && payload.roomId) {
                await deleteDoc(doc(firestoreDb, "vp_channels", payload.roomId));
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

    if (isCloudActive && firestoreDb) {
        try {
            const { doc, updateDoc, deleteDoc } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
            const ref = doc(firestoreDb, "vp_accounts", key);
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
    Object.keys(reg).forEach(k => {
        if (!reg[k].isAdmin) {
            reg[k].status = 'pending';
        }
    });
    saveLocalAccountsRegistry(reg);

    if (isCloudActive && firestoreDb) {
        try {
            const { collection, getDocs, updateDoc } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
            const snap = await getDocs(collection(firestoreDb, "vp_accounts"));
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
        action: 'ALL_APPROVALS_RESET'
    });
}

export async function verifyOrRegisterAccount(username, plaintextPassword, approvalMode = 'manual') {
    const key = username.trim().toLowerCase();
    const userHash = await hashStringSHA256(key + "_vp_user_salt");
    const passHash = await hashStringSHA256(plaintextPassword + "_vp_salt");

    const hasCustomUserHash = Boolean(APP_CONSTANTS.ADMIN_USER_HASH && APP_CONSTANTS.ADMIN_USER_HASH.length === 64);
    const hasCustomPassHash = Boolean(APP_CONSTANTS.ADMIN_PASS_HASH && APP_CONSTANTS.ADMIN_PASS_HASH.length === 64);

    const isAdminUser = hasCustomUserHash
        ? (userHash === APP_CONSTANTS.ADMIN_USER_HASH)
        : (key === (APP_CONSTANTS.ADMIN_USERNAME || 'zero01123').toLowerCase());

    if (isAdminUser) {
        const isValidPass = hasCustomPassHash
            ? (passHash === APP_CONSTANTS.ADMIN_PASS_HASH)
            : (plaintextPassword === (APP_CONSTANTS.ADMIN_DEFAULT_PASS || 'adminpass'));

        if (!isValidPass) {
            return { ok: false, error: "Invalid credentials." };
        }
        return { ok: true, isAdmin: true };
    }

    const registry = getLocalAccountsRegistry();

    if (isCloudActive && firestoreDb) {
        try {
            const { doc, getDoc, setDoc } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
            const ref = doc(firestoreDb, "vp_accounts", key);
            const snap = await getDoc(ref);
            if (snap.exists()) {
                const data = snap.data();
                if (data.passwordHash !== passHash) {
                    return { ok: false, error: "Passphrase mismatch for existing handle." };
                }
                const effectiveStatus = data.status || (registry[key] && registry[key].status) || 'pending';
                if (effectiveStatus !== 'approved') {
                    return { ok: false, pending: true, handle: username.trim() };
                }
                return { ok: true, isAdmin: Boolean(data.isAdmin) };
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
