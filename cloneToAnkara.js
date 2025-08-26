/**
 * Clone Istanbul fake users to Ankara in small batches.
 * Usage:
 *   node cloneToAnkara.js --limit=1 --dryRun
 *   node cloneToAnkara.js --limit=1
 *   node cloneToAnkara.js --start=101 --limit=5
 */

const admin = require("firebase-admin");
const { FieldValue } = require("firebase-admin/firestore");

// ----- simple argv parser (no yargs) -----
const argv = {};
process.argv.slice(2).forEach(arg => {
  if (arg.startsWith("--")) {
    const [key, val] = arg.replace(/^--/, "").split("=");
    argv[key] = val === undefined ? true : (isNaN(val) ? val : Number(val));
  }
});
if (argv.limit === undefined) argv.limit = 5;
if (argv.dryRun === undefined) argv.dryRun = false;

// ----- init with service account (explicit project) -----
const serviceAccount = require("./serviceAccount.json");
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  projectId: serviceAccount.project_id,
});
const auth = admin.auth();
const db = admin.firestore();
console.log("Using project:", serviceAccount.project_id);

// ----- constants / refs -----
const EMAIL_PREFIX = "a";
const EMAIL_DOMAIN = "a.com";

const CLONE_STATE_DOC = db.collection("metadata").doc("clone_state");
const CLONE_LOGS = db.collection("metadata").doc("clone_logs").collection("entries");
const USER_BATCHES_METADATA = db.collection("metadata").doc("user_batches");
const USERS_COLL = db.collection("users");
const USER_BATCHES_COLL = db.collection("user_batches");

// ----- helpers -----
function sourceEmailFromIndex(i) {
  return `${EMAIL_PREFIX}${i}@${EMAIL_DOMAIN}`;
}

// New emails start AFTER 300 (a1 -> a301, a2 -> a302, ...)
function newEmailForClone(i) {
  const newIndex = 300 + i;
  return `${EMAIL_PREFIX}${newIndex}@${EMAIL_DOMAIN}`;
}

function batchDocId(prefix, number) {
  return `${prefix}_batch_${number}`;
}

async function getCloneState() {
  const snap = await CLONE_STATE_DOC.get();
  if (snap.exists) return snap.data();
  const data = {
    nextIndex: 1,
    emailPrefix: EMAIL_PREFIX,
    emailDomain: EMAIL_DOMAIN,
    createdAt: FieldValue.serverTimestamp(),
  };
  if (!argv.dryRun) await CLONE_STATE_DOC.set(data, { merge: true });
  return data;
}

async function setNextIndex(next) {
  if (argv.dryRun) return;
  await CLONE_STATE_DOC.set(
    { nextIndex: next, updatedAt: FieldValue.serverTimestamp() },
    { merge: true }
  );
}

async function getUserByEmailOrNull(email) {
  try {
    const u = await auth.getUserByEmail(email);
    return u;
  } catch (e) {
    if (e.code === "auth/user-not-found") return null;
    throw e;
  }
}

async function createAuthUser(email) {
  if (argv.dryRun) {
    return { uid: `DRYRUN_${email}` };
  }
  const userRec = await auth.createUser({
    email,
    password: "AnkaraTest#123", // test
    emailVerified: true,
    disabled: false,
  });
  return userRec;
}

/** minimal preflight */
function preflightCheckUser(srcHeader, srcProfile) {
  if (!srcHeader || typeof srcHeader !== "object") return { ok: false, reason: "no_user_header" };
  if (!srcHeader.batchPrefix || typeof srcHeader.batchNumber !== "number")
    return { ok: false, reason: "bad_batch_info" };
  if (!srcProfile || typeof srcProfile !== "object")
    return { ok: false, reason: "no_src_profile" };
  return { ok: true };
}

/**
 * Decide target batch for prefix (man/wom/...). If current is full (>=120), roll to next.
 * Returns { targetBatchNumber, targetBatchRef }
 */
async function resolveTargetBatch(prefix) {
  return await db.runTransaction(async (tx) => {
    const metaSnap = await tx.get(USER_BATCHES_METADATA);
    if (!metaSnap.exists) throw new Error("metadata/user_batches doc missing");
    const meta = metaSnap.data();

    const currentKey = `${prefix}CurrentBatch`; // e.g. manCurrentBatch, womCurrentBatch
    let targetBatchNumber = meta[currentKey];
    if (typeof targetBatchNumber !== "number") {
      throw new Error(`Missing ${currentKey} in metadata/user_batches`);
    }

    let batchRef = USER_BATCHES_COLL.doc(batchDocId(prefix, targetBatchNumber));
    let batchSnap = await tx.get(batchRef);
    if (!batchSnap.exists) {
      tx.set(batchRef, { users: {} }, { merge: true });
      batchSnap = { exists: true, data: () => ({ users: {} }) };
    }
    const data = batchSnap.data() || {};
    const usersMap = data.users || {};
    const currentCount = Object.keys(usersMap).length;

    if (currentCount >= 120) {
      targetBatchNumber += 1;
      batchRef = USER_BATCHES_COLL.doc(batchDocId(prefix, targetBatchNumber));
      const newBatchSnap = await tx.get(batchRef);
      if (!newBatchSnap.exists) tx.set(batchRef, { users: {} }, { merge: true });
      tx.set(
        USER_BATCHES_METADATA,
        { [currentKey]: targetBatchNumber, lastUpdated: FieldValue.serverTimestamp() },
        { merge: true }
      );
    }

    return { targetBatchNumber, targetBatchRef: batchRef };
  });
}

async function cloneOne(index) {
  const sourceEmail = sourceEmailFromIndex(index);
  const newEmail = newEmailForClone(index);
  console.log(`\n[${index}] source=${sourceEmail} -> new=${newEmail}`);

  // 1) source in Auth
  const srcAuth = await getUserByEmailOrNull(sourceEmail);
  if (!srcAuth) {
    console.warn(`  - SKIP: source auth not found for ${sourceEmail}`);
    return { status: "skip_no_auth" };
  }
  const srcUid = srcAuth.uid;

  // 2) idempotency via clone_logs
  const logDoc = CLONE_LOGS.doc(srcUid);
  const logSnap = await logDoc.get();
  if (logSnap.exists) {
    console.warn(`  - SKIP: already cloned (clone_logs entry exists).`);
    return { status: "skip_already_cloned" };
  }

  // 3) read users/{srcUid}
  const userDocRef = USERS_COLL.doc(srcUid);
  const userDocSnap = await userDocRef.get();
  if (!userDocSnap.exists) {
    console.warn(`  - SKIP: users/${srcUid} doc missing`);
    return { status: "skip_no_user_doc" };
  }
  const userMinimal = userDocSnap.data() || {};
  const batchPrefix = userMinimal.batchPrefix;
  const batchNumber = userMinimal.batchNumber;
  if (!batchPrefix || typeof batchNumber !== "number") {
    console.warn(`  - SKIP: missing batchPrefix/batchNumber on users/${srcUid}`);
    return { status: "skip_bad_user_header" };
  }

  // 4) read user_batches/<prefix>_batch_<number> profile blob
  const srcBatchRef = USER_BATCHES_COLL.doc(batchDocId(batchPrefix, batchNumber));
  const srcBatchSnap = await srcBatchRef.get();
  if (!srcBatchSnap.exists) {
    console.warn(`  - SKIP: user_batches/${batchDocId(batchPrefix, batchNumber)} missing`);
    return { status: "skip_no_src_batch" };
  }
  const srcBatchData = srcBatchSnap.data() || {};
  const srcUsersMap = srcBatchData.users || {};
  const srcProfile = srcUsersMap[srcUid];
  if (!srcProfile) {
    console.warn(`  - SKIP: source profile not found in batch users map`);
    return { status: "skip_no_src_profile" };
  }

  // 5) preflight
  const check = preflightCheckUser(userMinimal, srcProfile);
  if (!check.ok) {
    console.warn(`  - SKIP: preflight failed (${check.reason})`);
    return { status: `skip_${check.reason}` };
  }

  // 6) decide target batch FIRST
  const { targetBatchNumber, targetBatchRef } = await resolveTargetBatch(batchPrefix);

  // 7) exact copies (only city + batchNumber change)
  const clonedProfile = { ...srcProfile, city: "Ankara" };

  const newUserHeader = { ...userMinimal };
  newUserHeader.city = "Ankara";
  newUserHeader.batchNumber = targetBatchNumber; // now defined

  // 8) create Auth user
  const newAuth = await createAuthUser(newEmail);
  const newUid = newAuth.uid;
  console.log(`  - New UID: ${newUid} | target batch: ${batchPrefix}_batch_${targetBatchNumber}`);

  // 9) write (batch)
  const writeBatch = db.batch();

  // 9a) user_batches/<target>.users[newUid] = clonedProfile
  writeBatch.set(
    targetBatchRef,
    { users: { [newUid]: clonedProfile } },
    { merge: true }
  );

  // 9b) users/{newUid} = newUserHeader
  writeBatch.set(USERS_COLL.doc(newUid), newUserHeader, { merge: true });

  // 9c) counters
  const counters = {
    userCount: FieldValue.increment(1),
    lastUpdated: FieldValue.serverTimestamp(),
  };
  if (batchPrefix === "man") counters.manUserCount = FieldValue.increment(1);
  else if (batchPrefix === "wom") counters.womUserCount = FieldValue.increment(1);
  writeBatch.set(USER_BATCHES_METADATA, counters, { merge: true });

  // 9d) minimal clone log (separate collection; UI doesn’t read this)
  writeBatch.set(CLONE_LOGS.doc(srcUid), {
    sourceUid: srcUid,
    sourceEmail,
    newUid,
    newEmail,
    clonedTo: "Ankara",
    batchPrefix,
    targetBatchNumber,
    timestamp: FieldValue.serverTimestamp(),
  });

  if (argv.dryRun) {
    console.log("  - DRY RUN: skipping writeBatch.commit()");
  } else {
    await writeBatch.commit();
  }

  return { status: "cloned", newUid, newEmail, targetBatchNumber };
}

(async () => {
  try {
    const state = await getCloneState();
    let startIndex = typeof argv.start === "number" ? argv.start : state.nextIndex;
    const limit = argv.limit;

    console.log(`Starting clone run: start=${startIndex}, limit=${limit}, dryRun=${argv.dryRun}`);

    let processed = 0;
    for (let i = 0; i < limit; i++) {
      const idx = startIndex + i;
      const result = await cloneOne(idx);
      processed++;
      // advance cursor even on skips so we don't get stuck
      await setNextIndex(idx + 1);
      console.log(`  -> Result: ${result.status}`);
    }

    console.log(`\nDone. Processed ${processed} users. Next start index set to ${startIndex + processed}.`);
    process.exit(0);
  } catch (e) {
    console.error("FATAL:", e);
    process.exit(1);
  }
})();
