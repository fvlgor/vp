import { firebaseConfig, APP_CONSTANTS } from './config.js';
import { hashStringSHA256 } from './crypto.js';

let firestoreDb = null;
let isCloudActive = false;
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

            const q = query(collection(firestoreDb, "vp_events"), orderBy("ts", "desc"), limit(25));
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
        const { collection, query, where, getDocs, deleteDoc } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
        const now = Date.now();

        const expiredEventsQuery = query(
            collection(firestoreDb, "vp_events"),
            where("expiresAtMs", "<=", now)
        );
        const eventSnaps = await getDocs(expiredEventsQuery);
        eventSnaps.forEach(docSnap => {
            deleteDoc(docSnap.ref).catch(() => {});
        });

        const sixMonthsCutoff = now - APP_CONSTANTS.CHANNEL_INACTIVITY_MS;
        const inactiveChannelsQuery = query(
            collection(firestoreDb, "vp_channels"),
            where("lastActive", "<=", sixMonthsCutoff)
        );
const chanSnaps = await getDocs(inactiveChannelsQuery);
        chanSnaps.forEach(docSnap => {
            deleteDoc(docSnap.ref).catch(() => {});
        });
    } catch (e) {}
}

export async function getCloudCollectionCounts() {
    if (!isCloudActive || !firestoreDb) {
        return { mode: 'Local Mode', events: 'N/A', accounts: 'N/A', channels: 'N/A' };
    }
    try {
        const { collection, getCountFromServer } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
        const [evSnap, accSnap, chSnap] = await Promise.all([
            getCountFromServer(collection(firestoreDb, "vp_events")),
            getCountFromServer(collection(firestoreDb, "vp_accounts")),
            getCountFromServer(collection(firestoreDb, "vp_channels"))
        ]);
        return {
            mode: 'Cloud Firestore',
            events: evSnap.data().count,
            accounts: accSnap.data().count,
            channels: chSnap.data().count
        };
    } catch (e) {
        return { mode: 'Error', events: 'Err', accounts: 'Err', channels: 'Err' };
    }
}

export async function broadcastEvent(payload) {
    bc.postMessage(payload);

    // Exclude high-frequency ephemeral heartbeats and PTT key-down states from Firestore writes
    const ephemeralTypes = ['PRESENCE', 'USER_LEAVE', 'PTT_STATE'];
    if (ephemeralTypes.includes(payload.type)) return;

    if (isCloudActive && firestoreDb) {
        try {
            const { collection, addDoc, doc, setDoc, deleteDoc } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");

            const ttlHours = (payload.message && payload.message.ttl)
                ? Math.min(payload.message.ttl, APP_CONSTANTS.MAX_MESSAGE_TTL_HOURS)
                : APP_CONSTANTS.MAX_MESSAGE_TTL_HOURS;
            const expiresAtMs = Date.now() + (ttlHours * 3600 * 1000);

            await addDoc(collection(firestoreDb, "vp_events"), {
                payload,
                ts: Date.now(),
                expiresAtMs
            });

            if (payload.type === 'CHANNEL_CREATED' && payload.room) {
                await setDoc(doc(firestoreDb, "vp_channels", payload.room.id), {
                    ...payload.room,
                    lastActive: Date.now()
                });
            } else if (payload.type === 'CHAT_MESSAGE' && payload.roomId && payload.roomId !== 'public-lobby') {
                await setDoc(doc(firestoreDb, "vp_channels", payload.roomId), {
                    lastActive: Date.now()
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
    await broadcastEvent({
        type: 'ADMIN_ACTION',
        action: 'ACCOUNT_STATUS_UPDATED',
        handleKey: key,
        status: status
    });
}

export async function verifyOrRegisterAccount(username, plaintextPassword, approvalMode = 'auto') {
    const key = username.trim().toLowerCase();
    const userHash = await hashStringSHA256(key + "_vp_user_salt");
    const passHash = await hashStringSHA256(plaintextPassword + "_vp_salt");

    // Support both hashed and fallback admin config
    const isAdminUser = (APP_CONSTANTS.ADMIN_USER_HASH && userHash === APP_CONSTANTS.ADMIN_USER_HASH)
        || (APP_CONSTANTS.ADMIN_USERNAME && key === APP_CONSTANTS.ADMIN_USERNAME);

    if (isAdminUser) {
        const expectedPassHash = APP_CONSTANTS.ADMIN_PASS_HASH
            || await hashStringSHA256((APP_CONSTANTS.ADMIN_DEFAULT_PASS || 'adminpass') + "_vp_salt");

        if (passHash !== expectedPassHash && plaintextPassword !== APP_CONSTANTS.ADMIN_DEFAULT_PASS) {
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
                const localStatus = registry[key] && registry[key].status ? registry[key].status : (data.status || 'approved');
                if (localStatus === 'pending') {
                    return { ok: false, error: "Account pending manual Administrator approval." };
                }
                return { ok: true, isAdmin: Boolean(data.isAdmin) };
            } else {
                const initialStatus = approvalMode === 'manual' ? 'pending' : 'approved';
                await setDoc(ref, { passwordHash: passHash, isAdmin: false, createdAt: Date.now() });
                registry[key] = { handle: username.trim(), passwordHash: passHash, isAdmin: false, status: initialStatus, createdAt: Date.now() };
                saveLocalAccountsRegistry(registry);

                if (initialStatus === 'pending') {
                    await broadcastEvent({
                        type: 'ACCOUNT_PENDING_APPROVAL',
                        account: { key, handle: username.trim(), passwordHash: passHash, createdAt: Date.now() }
                    });
                    return { ok: false, error: "Account registered and queued for manual Administrator approval." };
                }
                return { ok: true, isAdmin: false };
            }
        } catch (e) {}
    }

    // Local Registry Verification
    if (registry[key]) {
        if (registry[key].passwordHash !== passHash) {
            return { ok: false, error: "Passphrase mismatch for existing handle." };
        }
        if (registry[key].status === 'pending') {
            return { ok: false, error: "Account is awaiting manual Administrator approval." };
        }
        return { ok: true, isAdmin: Boolean(registry[key].isAdmin) };
    } else {
        const initialStatus = approvalMode === 'manual' ? 'pending' : 'approved';
        registry[key] = {
            handle: username.trim(),
            passwordHash: passHash,
            isAdmin: false,
            status: initialStatus,
            createdAt: Date.now()
        };
        saveLocalAccountsRegistry(registry);

        if (initialStatus === 'pending') {
            await broadcastEvent({
                type: 'ACCOUNT_PENDING_APPROVAL',
                account: { key, handle: username.trim(), passwordHash: passHash, createdAt: Date.now() }
            });
            return { ok: false, error: "Account registered and queued for manual Administrator approval." };
        }
        return { ok: true, isAdmin: false };
    }
}
