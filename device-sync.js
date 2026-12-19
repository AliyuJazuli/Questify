(() => {
  "use strict";

  const global = window;
  const STORAGE_KEY = "questify_device_sync_v1";
  const OWNER_KEY = "questify_device_sync_owner";
  const PEERJS_URL = "https://unpkg.com/peerjs@1.5.5/dist/peerjs.min.js";
  const QRCODE_URL = "https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js";
  const JSQR_URL = "https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js";
  const INVITE_LIFETIME_MS = 10 * 60 * 1000;
  const LEGACY_INVITE_LIFETIME_MS = 5 * 60 * 1000;
  const ENTITY_TYPES = ["habits", "challenges", "notes", "habitXpLedger", "monthlySummaries"];
  const MAX_SCANNER_DECODE_DIMENSION = 960;
  const SCANNER_DECODE_INTERVAL_MS = 200;
  const RESERVED_ENTITY_IDS = new Set(Object.getOwnPropertyNames(Object.prototype));
  const PROFILE_FIELDS = new Set([
    "name",
    "dailyGoal",
    "isOnboarded",
    "hasSeenTour",
    "hasCompletedTour",
    "hasSeenFirstStepWelcome",
    "streak",
    "lastCompletedDate",
  ]);
  const MAX_SYNC_BYTES = 10 * 1024 * 1024;
  const CHUNK_BYTES = 24 * 1024;
  const OWNER_LEASE_MS = 120000;
  const OWNER_HEARTBEAT_MS = 30000;
  const RECONNECT_BASE_DELAY_MS = 3000;
  const RECONNECT_MAX_DELAY_MS = 30000;
  const TAB_ID = randomHex(16);

  let metadata = null;
  let hooks = null;
  let peer = null;
  let peerReady = null;
  let ownerHeartbeat = null;
  let reconnectTimeout = null;
  let reconnectAttempt = 0;
  let connectionRequested = false;
  let ownsSyncTab = false;
  let pendingInvite = null;
  let pendingRequest = null;
  let inviteConnection = null;
  let inviteTokenFromUrl = null;
  let invitePeerId = null;
  let inviteExpiresAt = null;
  let pairingLinkError = false;
  let pairingQrUrl = "";
  let inviteExpiryInterval = null;
  let scannerOpen = false;
  let scannerStarting = false;
  let scannerRequestId = 0;
  let scannerMessage = "";
  let scannerStream = null;
  let scannerFrame = null;
  let scannerCanvas = null;
  let lastScannerDecodeAt = 0;
  let status = "idle";
  let statusMessage = "";
  let scriptLoads = new Map();
  let chunkBuffers = new Map();
  const connections = new Map();

  function randomHex(byteCount) {
    const bytes = new Uint8Array(byteCount);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function parsePairingInvite(value) {
    let url;
    try {
      url = new URL(value);
    } catch (error) {
      throw new Error("This QR code does not contain a valid Questify pairing link.");
    }
    if (url.origin !== window.location.origin || url.pathname !== window.location.pathname) {
      throw new Error("Scan a Questify pairing QR code from this site.");
    }
    const token = url.searchParams.get("syncInvite");
    const peerId = url.searchParams.get("syncPeer");
    const rawExpiry = url.searchParams.get("syncExpires");
    const expiresAt = rawExpiry === null
      ? Date.now() + LEGACY_INVITE_LIFETIME_MS
      : Number(rawExpiry);
    if (!token || !/^[a-f0-9]{48}$/i.test(token) ||
        !peerId || !/^[A-Za-z0-9_-]{1,100}$/.test(peerId) ||
        !Number.isSafeInteger(expiresAt)) {
      throw new Error("This QR code is missing valid Questify pairing details.");
    }
    if (expiresAt <= Date.now()) {
      throw new Error("This pairing QR code has expired. Ask the other device to create a new one.");
    }
    return { token, peerId, expiresAt };
  }

  function formatCountdown(expiresAt) {
    const seconds = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
    return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  }

  function getActiveInviteExpiry() {
    return pendingInvite?.expiresAt || (inviteTokenFromUrl ? inviteExpiresAt : null);
  }

  function stopInviteExpiryTimer() {
    if (inviteExpiryInterval) clearInterval(inviteExpiryInterval);
    inviteExpiryInterval = null;
  }

  function updateInviteExpiry() {
    const expiresAt = getActiveInviteExpiry();
    if (!expiresAt) {
      stopInviteExpiryTimer();
      return;
    }
    const countdown = formatCountdown(expiresAt);
    document.querySelectorAll("#sync-invite-countdown, #sync-manual-invite-countdown")
      .forEach((element) => { element.textContent = countdown; });
    if (expiresAt > Date.now()) return;

    if (pendingInvite) {
      pendingInvite = null;
      pairingQrUrl = "";
      if (pendingRequest) pendingRequest.connection.close();
      pendingRequest = null;
      setStatus("ready", "Pairing QR code expired after ten minutes. Create a new code to pair a device.");
    } else {
      inviteTokenFromUrl = null;
      invitePeerId = null;
      inviteExpiresAt = null;
      sessionStorage.removeItem("questify_sync_invite");
      inviteConnection?.close();
      setStatus("error", "This pairing QR code has expired. Ask the other device to create a new one.");
    }
    stopInviteExpiryTimer();
  }

  function startInviteExpiryTimer() {
    stopInviteExpiryTimer();
    if (!getActiveInviteExpiry()) return;
    updateInviteExpiry();
    if (getActiveInviteExpiry()) inviteExpiryInterval = setInterval(updateInviteExpiry, 1000);
  }

  function sanitizeIncomingNoteHtml(value) {
    if (typeof global.sanitizeStickyNoteHtml === "function") {
      return global.sanitizeStickyNoteHtml(value);
    }
    const template = document.createElement("template");
    template.innerHTML = value;
    template.content.querySelectorAll("script, style, iframe, object, embed, form, input, button").forEach((node) => node.remove());
    template.content.querySelectorAll("*").forEach((node) => {
      for (const attribute of [...node.attributes]) {
        if (/^on/i.test(attribute.name) || ["href", "src"].includes(attribute.name) &&
            !/^(https?:|mailto:|#)/i.test(attribute.value)) {
          node.removeAttribute(attribute.name);
        }
      }
    });
    return template.innerHTML.slice(0, 10000);
  }

  function makeVersion(counter, deviceId) {
    return { counter, deviceId };
  }

  function isValidVersion(version) {
    return Boolean(version &&
      Number.isSafeInteger(version.counter) &&
      version.counter >= 0 &&
      typeof version.deviceId === "string" &&
      version.deviceId.length <= 100);
  }

  function compareVersions(left, right) {
    if (!isValidVersion(left)) left = null;
    if (!isValidVersion(right)) right = null;
    if (!left) return right ? -1 : 0;
    if (!right) return 1;
    if (left.counter !== right.counter) return left.counter - right.counter;
    return String(left.deviceId).localeCompare(String(right.deviceId));
  }

  function nextVersion() {
    metadata.clock += 1;
    return makeVersion(metadata.clock, `${metadata.deviceId}:${TAB_ID}`);
  }

  function versionMap(type) {
    return metadata.versions[type];
  }

  function ensureMetadata() {
    if (metadata) return metadata;
    let saved = null;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch (error) {
      console.error("Could not read device sync data:", error);
      status = "error";
      statusMessage = "Saved sync settings could not be read. Remove this device's sync setup and pair it again.";
    }

    const validSaved = saved && saved.version === 1 && typeof saved.deviceId === "string";
    metadata = {
      version: 1,
      initialized: Boolean(saved?.initialized),
      deviceId: validSaved ? saved.deviceId : randomHex(16),
      clock: Number.isSafeInteger(saved?.clock) ? saved.clock : 0,
      pairedDevices: Array.isArray(saved?.pairedDevices) ? saved.pairedDevices : [],
      versions: Object.fromEntries(ENTITY_TYPES.map((type) => [type, saved?.versions?.[type] || {}])),
      tombstones: Object.fromEntries(ENTITY_TYPES.map((type) => [type, saved?.tombstones?.[type] || {}])),
      checkins: saved?.checkins && typeof saved.checkins === "object" ? saved.checkins : {},
      xpEvents: saved?.xpEvents && typeof saved.xpEvents === "object" ? saved.xpEvents : {},
      xpBaseline: Number.isFinite(saved?.xpBaseline) ? saved.xpBaseline : null,
      profile: saved?.profile && typeof saved.profile === "object" ? saved.profile : {},
      badges: Array.isArray(saved?.badges) ? saved.badges : [],
      baseline: saved?.baseline && typeof saved.baseline === "object" ? saved.baseline : null,
      pendingInvite: null,
    };
    return metadata;
  }

  function persistMetadata() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(metadata));
      return true;
    } catch (error) {
      console.error("Could not save device sync data:", error);
      status = "error";
      statusMessage = error?.name === "QuotaExceededError"
        ? "Browser storage is full. Sync changes cannot be saved on this device."
        : "Sync settings could not be saved. Check this browser's storage permissions.";
      notifyUi();
      return false;
    }
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function getSharedState(source) {
    const shared = {
      user: {
        name: source.user.name,
        dailyGoal: source.user.dailyGoal,
        isOnboarded: source.user.isOnboarded,
        hasSeenTour: source.user.hasSeenTour,
        hasCompletedTour: source.user.hasCompletedTour,
        hasSeenFirstStepWelcome: source.user.hasSeenFirstStepWelcome,
        streak: source.user.streak,
        lastCompletedDate: source.user.lastCompletedDate,
      },
      habits: clone(source.habits || []),
      challenges: clone((source.challenges || []).filter((item) => !item.isLockIn || item.completed)),
      notes: clone(source.notes || []),
      habitXpLedger: clone(source.habitXpLedger || []),
      monthlySummaries: clone(source.monthlySummaries || []),
      unlockedBadgeIds: [...new Set(source.unlockedBadgeIds || [])],
    };
    return shared;
  }

  function fingerprint(value) {
    const serialized = JSON.stringify(value);
    let first = 2166136261;
    let second = 0x9e3779b9;
    for (let index = 0; index < serialized.length; index += 1) {
      const code = serialized.charCodeAt(index);
      first = Math.imul(first ^ code, 16777619);
      second = Math.imul(second ^ code, 2246822519);
    }
    return `${serialized.length}:${(first >>> 0).toString(16)}${(second >>> 0).toString(16)}`;
  }

  function createBaseline(shared) {
    const records = {};
    for (const type of ENTITY_TYPES) {
      records[type] = {};
      for (const item of shared[type]) {
        records[type][getRecordId(type, item)] = fingerprint(recordComparable(type, item));
      }
    }
    return {
      records,
      checkins: Object.fromEntries(Object.entries(getCheckinMap(shared.habits)).map(([id, dates]) => [
        id,
        Object.fromEntries(Object.keys(dates).map((date) => [date, true])),
      ])),
      profile: getProfileFields(shared),
      xpEvents: getXpEvents(shared),
      badges: [...shared.unlockedBadgeIds],
    };
  }

  function getRecordId(type, item) {
    if (type === "habitXpLedger") {
      return typeof item.id === "string" ? item.id : `${item.habitId}:${item.date}`;
    }
    if (typeof item.id === "string" && item.id) return item.id;
    const serialized = JSON.stringify(item);
    let hash = 2166136261;
    for (let index = 0; index < serialized.length; index += 1) {
      hash = Math.imul(hash ^ serialized.charCodeAt(index), 16777619);
    }
    return `${type}-${(hash >>> 0).toString(16)}`;
  }

  function isValidEntityId(id) {
    return typeof id === "string" &&
      /^[A-Za-z0-9:_-]{1,160}$/.test(id) &&
      !RESERVED_ENTITY_IDS.has(id);
  }

  function sanitizeProfileValue(field, value) {
    if (field === "name") return typeof value === "string" ? value.slice(0, 40) : "";
    if (field === "dailyGoal") return Number.isFinite(value) ? Math.min(20, Math.max(1, Math.round(value))) : 3;
    if (field === "streak") return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
    if (field === "lastCompletedDate") {
      return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
    }
    return Boolean(value);
  }

  function sanitizeMonthlySummary(value, id) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(id || "") ||
        !value || value.id !== id || value.startDate !== `${id}-01` ||
        !Array.isArray(value.habits)) return null;
    const [year, month] = id.split("-").map(Number);
    const lastDay = new Date(year, month, 0).getDate();
    const expectedEndDate = `${id}-${String(lastDay).padStart(2, "0")}`;
    if (value.endDate !== expectedEndDate) return null;
    const safeCount = (number) =>
      Number.isFinite(number) ? Math.max(0, Math.floor(number)) : 0;
    return {
      ...value,
      habits: value.habits.filter((habit) =>
        habit && isValidEntityId(habit.habitId) &&
        typeof habit.title === "string" &&
        Number.isFinite(habit.percent) &&
        Number.isFinite(habit.completed) &&
        Number.isFinite(habit.expected)
      ).map((habit) => ({
        habitId: habit.habitId,
        title: habit.title.slice(0, 120),
        completed: safeCount(habit.completed),
        expected: safeCount(habit.expected),
        percent: Math.min(100, Math.max(0, habit.percent)),
      })),
      habitCheckins: safeCount(value.habitCheckins),
      expectedHabitCheckins: safeCount(value.expectedHabitCheckins),
      habitPercent: Math.min(100, Math.max(0, Number(value.habitPercent) || 0)),
      challengeCount: safeCount(value.challengeCount),
      lockInCount: safeCount(value.lockInCount),
      totalWins: safeCount(value.totalWins),
      generatedAt: typeof value.generatedAt === "string" ? value.generatedAt : "",
      notificationRecordedAt: typeof value.notificationRecordedAt === "string"
        ? value.notificationRecordedAt
        : null,
      systemNotificationSentAt: typeof value.systemNotificationSentAt === "string"
        ? value.systemNotificationSentAt
        : null,
    };
  }

  function recordComparable(type, item) {
    if (type !== "habits") return item;
    const { completedDates, xpAwardedDates, ...fields } = item;
    return fields;
  }

  function getRecordsById(type, rows) {
    return Object.fromEntries(rows.map((item) => [getRecordId(type, item), item]));
  }

  function getCheckinMap(habits) {
    const result = {};
    for (const habit of habits) {
      result[habit.id] = {};
      for (const date of new Set(habit.completedDates || [])) {
        result[habit.id][date] = { active: true, version: null };
      }
    }
    return result;
  }

  function getXpEvents(source) {
    const events = {};
    for (const entry of source.habitXpLedger) {
      const id = typeof entry.id === "string" ? entry.id : `${entry.habitId}:${entry.date}`;
      events[`habit:${id}`] = Number(entry.amount) || 0;
    }
    for (const challenge of source.challenges) {
      if (challenge.completed && Number.isFinite(challenge.xpValue)) {
        events[`challenge:${challenge.id}`] = challenge.xpValue;
      }
    }
    return events;
  }

  function getXpEventTotal(events) {
    return Object.values(events).reduce((total, amount) => total + (Number(amount) || 0), 0);
  }

  function getProfileFields(source) {
    return {
      name: source.user.name,
      dailyGoal: source.user.dailyGoal,
      isOnboarded: Boolean(source.user.isOnboarded),
      hasSeenTour: Boolean(source.user.hasSeenTour),
      hasCompletedTour: Boolean(source.user.hasCompletedTour),
      hasSeenFirstStepWelcome: Boolean(source.user.hasSeenFirstStepWelcome),
      streak: Number(source.user.streak) || 0,
      lastCompletedDate: source.user.lastCompletedDate || null,
    };
  }

  function seedMetadata(source) {
    if (metadata.initialized) {
      let updated = false;
      for (const dateMap of Object.values(metadata.checkins)) {
        if (!dateMap || typeof dateMap !== "object") continue;
        for (const checkin of Object.values(dateMap)) {
          if (checkin?.active && !isValidVersion(checkin.version)) {
            checkin.version = nextVersion();
            updated = true;
          }
        }
      }
      if (!metadata.baseline?.records) {
        metadata.baseline = createBaseline(getSharedState(source));
        updated = true;
      }
      if (updated) persistMetadata();
      return;
    }
    const shared = getSharedState(source);
    for (const type of ENTITY_TYPES) {
      for (const item of shared[type]) {
        const id = getRecordId(type, item);
        metadata.versions[type][id] = nextVersion();
      }
    }
    metadata.checkins = getCheckinMap(shared.habits);
    for (const dateMap of Object.values(metadata.checkins)) {
      for (const checkin of Object.values(dateMap)) {
        checkin.version = nextVersion();
      }
    }
    metadata.xpEvents = getXpEvents(shared);
    metadata.xpBaseline = Math.max(0, (Number(source.user.xp) || 0) - getXpEventTotal(metadata.xpEvents));
    metadata.badges = [...new Set(shared.unlockedBadgeIds)];
    for (const [field, value] of Object.entries(getProfileFields(shared))) {
      metadata.profile[field] = { value, version: nextVersion() };
    }
    metadata.baseline = createBaseline(shared);
    metadata.initialized = true;
    persistMetadata();
  }

  function touchCheckins(previous, currentCheckins) {
    let changed = false;
    for (const id of new Set([...Object.keys(previous.checkins || {}), ...Object.keys(currentCheckins)])) {
      const before = previous.checkins?.[id] || {};
      const after = currentCheckins[id] || {};
      for (const date of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const active = Boolean(after[date]);
        if (Boolean(before[date]) === active) continue;
        if (!metadata.checkins[id]) metadata.checkins[id] = {};
        metadata.checkins[id][date] = { active, version: nextVersion() };
        changed = true;
      }
    }
    return changed;
  }

  function recordLocalChanges(source) {
    ensureMetadata();
    const current = getSharedState(source);
    if (!metadata.baseline) {
      seedMetadata(source);
      return false;
    }
    const previous = metadata.baseline;
    const currentBaseline = createBaseline(current);
    let changed = touchCheckins(previous, currentBaseline.checkins);

    for (const type of ENTITY_TYPES) {
      const before = previous.records?.[type] || {};
      const after = currentBaseline.records[type];
      for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const prior = before[id];
        const next = after[id];
        if (prior && !next) {
          metadata.tombstones[type][id] = nextVersion();
          changed = true;
        } else if (next && prior !== next) {
          metadata.versions[type][id] = nextVersion();
          delete metadata.tombstones[type][id];
          changed = true;
        }
      }
    }

    const priorProfile = previous.profile || {};
    const nextProfile = currentBaseline.profile;
    const activityChanged = priorProfile.streak !== nextProfile.streak ||
      priorProfile.lastCompletedDate !== nextProfile.lastCompletedDate;
    if (activityChanged) {
      const version = nextVersion();
      metadata.profile.streak = { value: nextProfile.streak, version };
      metadata.profile.lastCompletedDate = { value: nextProfile.lastCompletedDate, version };
      changed = true;
    }
    for (const [field, value] of Object.entries(nextProfile)) {
      if (field === "streak" || field === "lastCompletedDate") continue;
      if (JSON.stringify(priorProfile[field]) !== JSON.stringify(value)) {
        metadata.profile[field] = { value, version: nextVersion() };
        changed = true;
      }
    }

    for (const [eventId, amount] of Object.entries(currentBaseline.xpEvents)) {
      if (!Object.prototype.hasOwnProperty.call(metadata.xpEvents, eventId)) {
        metadata.xpEvents[eventId] = amount;
        changed = true;
      }
    }
    for (const id of currentBaseline.badges) {
      if (!metadata.badges.includes(id)) {
        metadata.badges.push(id);
        changed = true;
      }
    }

    metadata.baseline = currentBaseline;
    persistMetadata();
    if (changed) broadcastSnapshot();
    return changed;
  }

  function mergeVersionedRecords(type, incoming, stateRows) {
    const local = getRecordsById(type, stateRows);
    const incomingRecords = Array.isArray(incoming.records?.[type]) ? incoming.records[type] : [];
    for (const entry of incomingRecords) {
      if (!entry || !isValidEntityId(entry.id) || !entry.value || typeof entry.value !== "object") continue;
      if (!isValidVersion(entry.version)) continue;
      const incomingValue = type === "monthlySummaries"
        ? sanitizeMonthlySummary(entry.value, entry.id)
        : clone(entry.value);
      if (!incomingValue) continue;
      const localVersion = versionMap(type)[entry.id];
      const remoteVersion = entry.version;
      const tombstone = metadata.tombstones[type][entry.id];
      const shouldApplyRemote = compareVersions(remoteVersion, localVersion) > 0 &&
        compareVersions(remoteVersion, tombstone) > 0;
      if (shouldApplyRemote) {
        local[entry.id] = incomingValue;
        versionMap(type)[entry.id] = remoteVersion;
        delete metadata.tombstones[type][entry.id];
      }
      if (type === "challenges" && (local[entry.id]?.completed || entry.value.completed)) {
        const existing = local[entry.id] || {};
        const completedDates = [existing.dateCompleted, entry.value.dateCompleted]
          .filter((date) => typeof date === "string")
          .sort();
        const completionChanged = !existing.completed ||
          (completedDates.length && existing.dateCompleted !== completedDates[0]);
        if (completionChanged) {
          local[entry.id] = {
            ...existing,
            completed: true,
            dateCompleted: completedDates[0] || existing.dateCompleted || null,
          };
          versionMap(type)[entry.id] = nextVersion();
        }
      }
    }

    const tombstones = incoming.tombstones?.[type] || {};
    for (const [id, remoteVersion] of Object.entries(tombstones)) {
      if (!isValidVersion(remoteVersion)) continue;
      const localVersion = versionMap(type)[id];
      if (compareVersions(remoteVersion, metadata.tombstones[type][id]) <= 0 ||
          compareVersions(remoteVersion, localVersion) <= 0) continue;
      delete local[id];
      metadata.tombstones[type][id] = remoteVersion;
    }
    return Object.values(local);
  }

  function mergeIncomingSnapshot(incoming, source) {
    if (!incoming || incoming.kind !== "snapshot" || incoming.version !== 1 ||
        typeof incoming.deviceId !== "string" || incoming.deviceId === metadata.deviceId) return false;
    const encodedSize = new Blob([JSON.stringify(incoming)]).size;
    if (encodedSize > MAX_SYNC_BYTES) {
      throw new Error("The other device sent more data than Questify can safely sync at once.");
    }

    const before = JSON.stringify({
      shared: getSharedState(source),
      xp: source.user.xp,
      level: source.user.level,
    });
    for (const type of ENTITY_TYPES) {
      const versions = incoming.versions?.[type] || {};
      for (const [id, version] of Object.entries(versions)) {
        if (!isValidEntityId(id)) continue;
        if (isValidVersion(version)) metadata.clock = Math.max(metadata.clock, version.counter);
      }
      const tombstones = incoming.tombstones?.[type] || {};
      for (const [id, version] of Object.entries(tombstones)) {
        if (!isValidEntityId(id)) continue;
        if (isValidVersion(version)) metadata.clock = Math.max(metadata.clock, version.counter);
      }
      source[type] = mergeVersionedRecords(type, incoming, source[type] || []);
      for (const [id, version] of Object.entries(versions)) {
        if (!isValidEntityId(id)) continue;
        if (isValidVersion(version) && compareVersions(version, versionMap(type)[id]) > 0) {
          versionMap(type)[id] = version;
        }
      }
      for (const [id, version] of Object.entries(tombstones)) {
        if (!isValidEntityId(id)) continue;
        if (isValidVersion(version) && compareVersions(version, metadata.tombstones[type][id]) > 0) {
          metadata.tombstones[type][id] = version;
        }
      }
    }

    for (const [habitId, dateMap] of Object.entries(incoming.checkins || {})) {
      if (!isValidEntityId(habitId)) continue;
      if (!metadata.checkins[habitId]) metadata.checkins[habitId] = {};
      for (const [date, remote] of Object.entries(dateMap || {})) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
        const local = metadata.checkins[habitId][date];
        if (!remote || !isValidVersion(remote.version) ||
            compareVersions(remote.version, local?.version) <= 0) continue;
        metadata.checkins[habitId][date] = { active: Boolean(remote.active), version: remote.version };
        metadata.clock = Math.max(metadata.clock, remote.version?.counter || 0);
      }
    }
    const habits = getRecordsById("habits", source.habits);
    for (const [habitId, dateMap] of Object.entries(metadata.checkins)) {
      if (!habits[habitId]) continue;
      habits[habitId].completedDates = Object.entries(dateMap)
        .filter(([, item]) => item.active)
        .map(([date]) => date)
        .sort();
    }
    source.habits = Object.values(habits);

    for (const [eventId, amount] of Object.entries(incoming.xpEvents || {})) {
      if (!/^(habit|challenge):[A-Za-z0-9:_-]{1,160}$/.test(eventId) ||
          !Number.isFinite(amount) || amount < 0 || amount > 10000000) continue;
      if (!Object.prototype.hasOwnProperty.call(metadata.xpEvents, eventId)) {
        metadata.xpEvents[eventId] = amount;
      }
    }
    for (const habit of source.habits) {
      habit.xpAwardedDates = Object.keys(metadata.xpEvents)
        .filter((id) => id.startsWith(`habit:${habit.id}:`))
        .map((id) => id.slice(`habit:${habit.id}:`.length));
    }
    metadata.xpBaseline = Math.max(metadata.xpBaseline || 0, Number(incoming.xpBaseline) || 0);

    for (const [field, remote] of Object.entries(incoming.profile || {})) {
      if (!PROFILE_FIELDS.has(field) || !remote || !isValidVersion(remote.version)) continue;
      remote.value = sanitizeProfileValue(field, remote.value);
      const local = metadata.profile[field];
      if (["isOnboarded", "hasSeenTour", "hasCompletedTour", "hasSeenFirstStepWelcome"].includes(field)) {
        const value = Boolean(local?.value || remote.value);
        metadata.profile[field] = {
          value,
          version: compareVersions(remote.version, local?.version) > 0 ? remote.version : local?.version,
        };
      } else if (compareVersions(remote.version, local?.version) > 0) {
        metadata.profile[field] = clone(remote);
      }
      metadata.clock = Math.max(metadata.clock, remote.version.counter);
    }
    source.user = { ...source.user };
    for (const [field, value] of Object.entries(metadata.profile)) {
      if (value && Object.prototype.hasOwnProperty.call(value, "value")) {
        source.user[field] = sanitizeProfileValue(field, value.value);
        value.value = source.user[field];
      }
    }
    metadata.badges = [...new Set([
      ...metadata.badges,
      ...(Array.isArray(incoming.badges) ? incoming.badges.filter((id) => typeof id === "string" && id.length <= 100) : []),
    ])];
    source.unlockedBadgeIds = [...new Set([...(source.unlockedBadgeIds || []), ...metadata.badges])];
    source.user.xp = Math.max(0, metadata.xpBaseline || 0) + getXpEventTotal(metadata.xpEvents);
    source.user.level = hooks.calculateLevel
      ? hooks.calculateLevel(source.user.xp)
      : Math.max(1, Math.floor(source.user.xp / 100) + 1);
    for (const note of source.notes) {
      note.title = typeof note.title === "string" ? note.title.slice(0, 80) : "Untitled note";
      note.content = typeof note.content === "string" ? note.content.slice(0, 2000) : "";
      note.contentHtml = typeof note.contentHtml === "string"
        ? sanitizeIncomingNoteHtml(note.contentHtml)
        : "";
      note.screenshotDataUrl = typeof note.screenshotDataUrl === "string" &&
        note.screenshotDataUrl.length <= 2 * 1024 * 1024 &&
        /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(note.screenshotDataUrl)
        ? note.screenshotDataUrl
        : "";
    }
    metadata.baseline = createBaseline(getSharedState(source));
    persistMetadata();
    return before !== JSON.stringify({
      shared: getSharedState(source),
      xp: source.user.xp,
      level: source.user.level,
    });
  }

  function createSnapshot(source = hooks?.getState?.()) {
    const shared = getSharedState(source);
    const records = {};
    for (const type of ENTITY_TYPES) {
      records[type] = shared[type].map((value) => {
        const id = getRecordId(type, value);
        return { id, value, version: versionMap(type)[id] || makeVersion(0, metadata.deviceId) };
      });
    }
    return {
      kind: "snapshot",
      version: 1,
      deviceId: metadata.deviceId,
      sentAt: Date.now(),
      records,
      versions: metadata.versions,
      tombstones: metadata.tombstones,
      checkins: metadata.checkins,
      xpEvents: metadata.xpEvents,
      xpBaseline: metadata.xpBaseline || 0,
      profile: metadata.profile,
      badges: metadata.badges,
    };
  }

  function supportsGzipCompression() {
    return typeof CompressionStream === "function" &&
      typeof DecompressionStream === "function" &&
      typeof TextEncoder === "function" &&
      typeof TextDecoder === "function" &&
      typeof Blob !== "undefined" &&
      typeof Blob.prototype.stream === "function" &&
      typeof Response === "function";
  }

  async function compressToBase64(text) {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  }

  async function decompressFromBase64(encoded) {
    const binary = atob(encoded);
    const compressedBytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      compressedBytes[index] = binary.charCodeAt(index);
    }
    const stream = new Blob([compressedBytes])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"));
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let decodedBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      decodedBytes += value.byteLength;
      if (decodedBytes > MAX_SYNC_BYTES) {
        await reader.cancel();
        throw new Error("The other device sent more data than Questify can safely sync at once.");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  }

  async function sendPayload(connection, value) {
    if (!connection?.open) return;
    const serialized = JSON.stringify(value);
    const serializedBytes = new Blob([serialized]).size;
    if (serializedBytes > MAX_SYNC_BYTES) {
      setStatus("error", "This sync update exceeds the 10 MB safety limit. Remove large images or notes, then retry.");
      return;
    }
    if (serializedBytes <= CHUNK_BYTES) {
      connection.send(value);
      return;
    }
    let transferData = serialized;
    let encoding = "json";
    if (connection._questifyCanReceiveGzip && supportsGzipCompression()) {
      const compressed = await compressToBase64(serialized);
      if (compressed.length < serialized.length) {
        transferData = compressed;
        encoding = "gzip-base64";
      }
    }
    const transferId = randomHex(8);
    const total = Math.ceil(transferData.length / CHUNK_BYTES);
    for (let index = 0; index < total; index += 1) {
      connection.send({
        kind: "chunk",
        transferId,
        index,
        total,
        encoding,
        data: transferData.slice(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES),
      });
    }
  }

  function sendSnapshot(connection) {
    const reportFailure = (error) => {
      console.error("Could not prepare Questify sync data:", error);
      setStatus("error", "Questify couldn't prepare this device's data for sync.");
    };
    try {
      sendPayload(connection, createSnapshot()).catch(reportFailure);
    } catch (error) {
      reportFailure(error);
    }
  }

  function broadcastSnapshot() {
    for (const connection of connections.values()) {
      if (connection.open && connection._questifyPaired) sendSnapshot(connection);
    }
  }

  function notifyUi() {
    hooks?.onUiChange?.();
  }

  function setStatus(nextStatus, message = "") {
    status = nextStatus;
    statusMessage = message;
    notifyUi();
  }

  function loadScript(url, globalName) {
    if (global[globalName]) return Promise.resolve(global[globalName]);
    if (scriptLoads.has(url)) return scriptLoads.get(url);
    let promise;
    promise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = url;
      script.async = true;
      script.referrerPolicy = "no-referrer";
      script.onload = () => global[globalName]
        ? resolve(global[globalName])
        : reject(new Error("The sync library loaded without exposing its expected API."));
      script.onerror = () => reject(new Error("Questify couldn't load a required sync library. Check your internet connection and retry."));
      document.head.appendChild(script);
    }).catch((error) => {
      if (scriptLoads.get(url) === promise) scriptLoads.delete(url);
      throw error;
    });
    scriptLoads.set(url, promise);
    return promise;
  }

  function stopScanner() {
    scannerRequestId += 1;
    scannerOpen = false;
    scannerStarting = false;
    if (scannerFrame !== null) cancelAnimationFrame(scannerFrame);
    scannerFrame = null;
    if (scannerStream) scannerStream.getTracks().forEach((track) => track.stop());
    scannerStream = null;
    const video = document.getElementById("sync-scanner-video");
    if (video) {
      video.pause();
      video.srcObject = null;
    }
  }

  function acceptScannedInvite(value) {
    const invite = parsePairingInvite(value);
    if (invite.peerId === metadata.deviceId) {
      throw new Error("This is this device's own pairing code. Scan the code shown on your other device.");
    }
    stopScanner();
    inviteTokenFromUrl = invite.token;
    invitePeerId = invite.peerId;
    inviteExpiresAt = invite.expiresAt;
    try {
      sessionStorage.setItem("questify_sync_invite", JSON.stringify(invite));
    } catch (error) {
      console.error("Could not save the pending device pairing:", error);
    }
    scannerMessage = "";
    setStatus("connecting", "Pairing QR code scanned. Connecting to the other device…");
    startInviteExpiryTimer();
    if (peer?.open) startInviteConnection();
    else     startPeer().catch((error) => {
      console.error("Could not start device sync after scanning a pairing link:", error);
    });
  }

  function scanScannerFrame() {
    if (!scannerOpen) return;
    const video = document.getElementById("sync-scanner-video");
    const decoder = global.jsQR;
    if (video && decoder && video.readyState >= 2 && video.videoWidth > 0 &&
        Date.now() - lastScannerDecodeAt >= SCANNER_DECODE_INTERVAL_MS) {
      lastScannerDecodeAt = Date.now();
      try {
        const context = scannerCanvas.getContext("2d", { willReadFrequently: true });
        if (!context) {
          throw new Error("Questify couldn't prepare the camera image for QR scanning.");
        }
        const scale = Math.min(
          1,
          MAX_SCANNER_DECODE_DIMENSION / Math.max(video.videoWidth, video.videoHeight)
        );
        scannerCanvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        scannerCanvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        context.drawImage(video, 0, 0, scannerCanvas.width, scannerCanvas.height);
        const image = context.getImageData(0, 0, scannerCanvas.width, scannerCanvas.height);
        const result = decoder(image.data, image.width, image.height, {
          inversionAttempts: "dontInvert",
        });
        if (result?.data) {
          try {
            acceptScannedInvite(result.data);
            notifyUi();
            return;
          } catch (error) {
            scannerMessage = error.message || "That QR code could not be used for Questify pairing.";
            const message = document.getElementById("sync-scanner-message");
            if (message) message.textContent = scannerMessage;
          }
        }
      } catch (error) {
        console.error("Could not decode a Questify pairing QR frame:", error);
        stopScanner();
        setStatus("error", "The camera opened, but Questify couldn't decode the QR image. Reopen the scanner and try a brighter, larger code.");
        return;
      }
    }
    scannerFrame = requestAnimationFrame(scanScannerFrame);
  }

  async function startScanner() {
    if (scannerOpen || scannerStarting) return;
    const requestId = ++scannerRequestId;
    scannerOpen = true;
    scannerStarting = true;
    scannerMessage = "Allow camera access to scan a pairing QR code.";
    notifyUi();
    document.querySelector(".device-sync__scanner")?.scrollIntoView({ block: "center" });
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Camera scanning requires a supported browser and a secure HTTPS connection.");
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: MAX_SCANNER_DECODE_DIMENSION },
          height: { ideal: 720 },
        },
      });
      if (!scannerOpen || requestId !== scannerRequestId) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      scannerStream = stream;
      scannerMessage = "Loading the on-device QR reader…";
      const message = document.getElementById("sync-scanner-message");
      if (message) message.textContent = scannerMessage;
      const video = document.getElementById("sync-scanner-video");
      if (video) {
        video.srcObject = stream;
        await video.play();
      }
      await loadScript(JSQR_URL, "jsQR");
      if (!scannerOpen || requestId !== scannerRequestId) return;
      scannerStarting = false;
      scannerMessage = "Point your camera at the pairing QR code.";
      scannerCanvas = document.createElement("canvas");
      if (message) message.textContent = scannerMessage;
      scannerFrame = requestAnimationFrame(scanScannerFrame);
    } catch (error) {
      if (!scannerOpen || requestId !== scannerRequestId) return;
      stopScanner();
      const message = error?.name === "NotAllowedError"
        ? "Camera access was denied. Allow camera access in your browser and try again."
        : error?.name === "NotFoundError"
        ? "No camera was found on this device."
        : error.message || "Questify couldn't start the QR scanner.";
      scannerMessage = "";
      setStatus("error", message);
    }
  }

  function readOwner() {
    try {
      return JSON.parse(localStorage.getItem(OWNER_KEY) || "null");
    } catch (error) {
      console.error("Could not read the sync-tab lease:", error);
      return null;
    }
  }

  function writeOwner() {
    try {
      localStorage.setItem(OWNER_KEY, JSON.stringify({ tabId: TAB_ID, expiresAt: Date.now() + OWNER_LEASE_MS }));
      return true;
    } catch (error) {
      console.error("Could not claim the sync-tab lease:", error);
      setStatus("error", "Questify can't coordinate sync tabs because browser storage is unavailable.");
      return false;
    }
  }

  function claimSyncTab() {
    const owner = readOwner();
    if (owner && owner.tabId !== TAB_ID && owner.expiresAt > Date.now()) {
      ownsSyncTab = false;
      return false;
    }
    ownsSyncTab = writeOwner();
    if (!ownsSyncTab) return false;
    if (ownerHeartbeat) clearInterval(ownerHeartbeat);
    ownerHeartbeat = setInterval(() => {
      const current = readOwner();
      if (current?.tabId !== TAB_ID) {
        clearInterval(ownerHeartbeat);
        ownerHeartbeat = null;
        ownsSyncTab = false;
        peer?.destroy();
        peer = null;
        setStatus("error", "Sync is active in another Questify tab. Close that tab or reopen this page to take over.");
        return;
      }
      writeOwner();
    }, OWNER_HEARTBEAT_MS);
    return true;
  }

  function releaseSyncTab() {
    connectionRequested = false;
    reconnectAttempt = 0;
    if (reconnectTimeout) clearTimeout(reconnectTimeout);
    reconnectTimeout = null;
    stopScanner();
    stopInviteExpiryTimer();
    for (const connection of connections.values()) {
      if (connection._questifyOpenTimeout) clearTimeout(connection._questifyOpenTimeout);
      connection._questifyOpenTimeout = null;
    }
    connections.clear();
    chunkBuffers.clear();
    inviteConnection = null;
    pendingRequest = null;
    if (ownerHeartbeat) clearInterval(ownerHeartbeat);
    ownerHeartbeat = null;
    if (ownsSyncTab && readOwner()?.tabId === TAB_ID) {
      localStorage.removeItem(OWNER_KEY);
    }
    ownsSyncTab = false;
    const activePeer = peer;
    peer = null;
    peerReady = null;
    activePeer?.destroy();
  }

  function getPairedDevice(deviceId) {
    return metadata.pairedDevices.find((item) => item.deviceId === deviceId);
  }

  function getDeviceName() {
    const savedName = localStorage.getItem("questify_sync_device_name");
    return savedName || "Questify device";
  }

  function saveDeviceName(name) {
    const clean = String(name || "").trim().slice(0, 40);
    if (!clean) throw new Error("Enter a name for this device.");
    localStorage.setItem("questify_sync_device_name", clean);
    return clean;
  }

  function upsertPairedDevice(device) {
    const existing = getPairedDevice(device.deviceId);
    if (existing) Object.assign(existing, device);
    else metadata.pairedDevices.push(device);
    persistMetadata();
  }

  function connectToKnownDevices() {
    if (!peer?.open || peer.disconnected || peer.destroyed) return;
    for (const device of metadata.pairedDevices) {
      if (device.peerId === metadata.deviceId) continue;
      const existingConnection = connections.get(device.deviceId);
      if (existingConnection?.open || existingConnection?._questifyOpenTimeout) continue;
      if (existingConnection) connections.delete(device.deviceId);
      const connection = peer.connect(device.peerId, { reliable: true });
      setupConnection(connection, device);
    }
  }

  function updatePairedConnectionStatus(connectedMessage) {
    const total = metadata.pairedDevices.length;
    if (!total) return;
    const connected = metadata.pairedDevices.filter((device) => {
      const connection = connections.get(device.deviceId);
      return connection?.open && connection._questifyPaired;
    }).length;
    if (connected < total) {
      const message = connected
        ? `Connected to ${connected} of ${total} paired devices. Questify is retrying the rest automatically.`
        : total === 1
          ? "Your paired device is offline. Questify will keep retrying automatically while this page is open."
          : `None of your ${total} paired devices are online. Questify will keep retrying automatically while this page is open.`;
      setStatus("reconnecting", message);
      return;
    }
    setStatus("connected", connectedMessage);
  }

  function scheduleReconnect(delayOverride = null) {
    if (!connectionRequested || reconnectTimeout) return;
    const delay = delayOverride === null
      ? Math.min(RECONNECT_BASE_DELAY_MS * (2 ** reconnectAttempt), RECONNECT_MAX_DELAY_MS)
      : delayOverride;
    reconnectAttempt = Math.min(reconnectAttempt + 1, 4);
    setStatus("reconnecting", `Questify will retry the connection in ${Math.max(1, Math.ceil(delay / 1000))} seconds.`);
    reconnectTimeout = setTimeout(() => {
      reconnectTimeout = null;
      if (!connectionRequested) return;
      if (peer && !peer.destroyed && peer.disconnected) {
        try {
          peer.reconnect();
        } catch (error) {
          console.error("Could not reconnect to the PeerJS signaling service:", error);
        }
        scheduleReconnect(15000);
        return;
      }
      if (peer?.open) {
        reconnectAttempt = 0;
        connectToKnownDevices();
        if (inviteTokenFromUrl && !inviteConnection) startInviteConnection();
        return;
      }
      if (peer && !peer.destroyed) {
        const failedPeer = peer;
        peer = null;
        peerReady = null;
        failedPeer.destroy();
      }
      peerReady = null;
      startPeer().then(() => {
        reconnectAttempt = 0;
        connectToKnownDevices();
      }).catch((error) => {
        console.error("Automatic device sync retry failed:", error);
      });
    }, delay);
  }

  function waitForPeerOpen(peerInstance) {
    if (peerInstance.open) return Promise.resolve(peerInstance);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("The signaling service did not respond in time.")), 15000);
      peerInstance.once("open", () => {
        clearTimeout(timeout);
        resolve(peerInstance);
      });
      peerInstance.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });
  }

  function handlePeerStartFailure(error, failedPeer) {
    if (peer === failedPeer) peer = null;
    peerReady = null;
    if (failedPeer && !failedPeer.open && !failedPeer.destroyed) failedPeer.destroy();
    const anotherTab = error?.message?.includes("Another Questify tab is already handling");
    if (anotherTab) {
      setStatus("error", error.message);
      return;
    }
    const message = error?.type === "unavailable-id"
      ? "This device's sync ID is still registered. Questify will retry automatically; close any other Questify tab if it persists."
      : "Questify couldn't connect to the signaling service. It will keep retrying while this page is open.";
    setStatus("reconnecting", message);
    if (connectionRequested) scheduleReconnect();
  }

  function startPeer() {
    ensureMetadata();
    connectionRequested = true;
    if (peer?.open && !peer.disconnected) return Promise.resolve(peer);
    if (peer && !peer.destroyed) {
      if (peer.disconnected) {
        try {
          peer.reconnect();
          scheduleReconnect(15000);
        } catch (error) {
          console.error("Could not reconnect to the PeerJS signaling service:", error);
          scheduleReconnect();
        }
      }
      if (peerReady) return peerReady;
      peerReady = waitForPeerOpen(peer).catch((error) => {
        handlePeerStartFailure(error, peer);
        throw error;
      });
      return peerReady;
    }
    if (peer?.destroyed) peer = null;
    if (peerReady) return peerReady;
    peerReady = loadScript(PEERJS_URL, "Peer").then((PeerConstructor) => {
      if (!claimSyncTab()) {
        throw new Error("Another Questify tab is already handling this device's sync connection.");
      }
      setStatus("connecting", "Connecting to the PeerJS signaling service…");
      const createdPeer = new PeerConstructor(metadata.deviceId, { debug: 0 });
      peer = createdPeer;
      createdPeer.on("open", () => {
        if (peer !== createdPeer) return;
        reconnectAttempt = 0;
        if (reconnectTimeout) clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
        setStatus(metadata.pairedDevices.length ? "reconnecting" : "ready",
          metadata.pairedDevices.length
            ? "Signaling is ready. Connecting to paired devices…"
            : "Device is available for pairing.");
        connectToKnownDevices();
        if (inviteTokenFromUrl) startInviteConnection();
      });
      createdPeer.on("connection", (connection) => setupConnection(connection, null));
      createdPeer.on("disconnected", () => {
        if (peer !== createdPeer) return;
        peerReady = null;
        setStatus("reconnecting", "Signaling connection lost. Questify is reconnecting automatically…");
        if (reconnectTimeout) clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
        try {
          createdPeer.reconnect();
        } catch (error) {
          console.error("Could not reconnect to the PeerJS signaling service:", error);
        }
        scheduleReconnect(15000);
      });
      createdPeer.on("error", (error) => {
        if (peer !== createdPeer) return;
        console.error("PeerJS device sync error:", error);
        const description = error?.type === "unavailable-id"
          ? "This device's sync ID is still registered. Questify will retry automatically; close any other Questify tab if it persists."
          : error?.type === "network"
          ? "The signaling service is unreachable. Questify will retry automatically while this page is open."
          : "Questify couldn't establish a device sync connection. It will retry automatically.";
        setStatus("reconnecting", description);
        scheduleReconnect();
      });
      createdPeer.on("close", () => {
        if (peer === createdPeer) {
          peer = null;
          peerReady = null;
        }
        if (connectionRequested) {
          setStatus("reconnecting", "The sync connection closed. Questify is restarting it automatically…");
          scheduleReconnect();
        } else {
          setStatus("disconnected", "Device sync is disconnected.");
        }
      });
      return waitForPeerOpen(createdPeer);
    }).catch((error) => {
      handlePeerStartFailure(error, peer);
      throw error;
    });
    return peerReady;
  }

  function resumeDeviceSync() {
    if (!hooks) return;
    ensureMetadata();
    if (!metadata.pairedDevices.length && !inviteTokenFromUrl && !pendingInvite) return;
    if (reconnectTimeout) {
      clearTimeout(reconnectTimeout);
      reconnectTimeout = null;
    }

    connectionRequested = true;
    startInviteExpiryTimer();
    if (peer?.open && !peer.disconnected) {
      connectToKnownDevices();
      if (inviteTokenFromUrl && !inviteConnection) startInviteConnection();
      return;
    }

    startPeer().then(() => {
      connectToKnownDevices();
      if (inviteTokenFromUrl && !inviteConnection) startInviteConnection();
    }).catch((error) => {
      console.error("Could not resume device sync automatically:", error);
    });
  }

  function handlePageShow(event) {
    if (event.persisted) resumeDeviceSync();
  }

  function handleVisibilityChange() {
    if (!document.hidden) resumeDeviceSync();
  }

  function startInviteConnection() {
    if (!peer?.open || !inviteTokenFromUrl || inviteConnection) return;
    if (!invitePeerId || invitePeerId.length > 100) {
      setStatus("error", "This pairing link is incomplete. Ask the other device for a new QR code.");
      inviteTokenFromUrl = null;
      inviteExpiresAt = null;
      stopInviteExpiryTimer();
      return;
    }
    setStatus("connecting", "Connecting to the device that created this QR code…");
    inviteConnection = peer.connect(invitePeerId, { reliable: true });
    setupConnection(inviteConnection, null);
    inviteConnection.on("open", () => {
      inviteConnection.send({
        type: "pair-request",
        token: inviteTokenFromUrl,
        deviceId: metadata.deviceId,
        deviceName: getDeviceName(),
        pairingQrUrl,
      });
    });
  }

  function setupConnection(connection, knownDevice) {
    if (!connection) return;
    const shouldRetry = Boolean(knownDevice) || connection === inviteConnection;
    if (shouldRetry) {
      connection._questifyOpenTimeout = setTimeout(() => {
        if (connection.open) return;
        connection.close();
        setStatus("reconnecting", "The other device did not respond yet. Questify will retry automatically.");
        scheduleReconnect();
      }, 15000);
    }
    connection.on("open", () => {
      if (connection._questifyOpenTimeout) clearTimeout(connection._questifyOpenTimeout);
      connection._questifyOpenTimeout = null;
      connection.send({
        type: "sync-capabilities",
        compression: supportsGzipCompression() ? "gzip" : "none",
      });
      const paired = knownDevice || metadata.pairedDevices.find((item) => item.peerId === connection.peer);
      if (paired) {
        connection._questifyPaired = true;
        connection._questifyDeviceId = paired.deviceId;
        connection.send({
          type: "hello",
          deviceId: metadata.deviceId,
          deviceName: getDeviceName(),
          sharedKey: paired.sharedKey,
        });
        updatePairedConnectionStatus("Connected. Changes sync directly between your devices.");
        return;
      }
    });

    connection.on("data", (data) => {
      try {
        if (data?.kind === "chunk") {
          receiveChunk(connection, data).catch((error) => {
            console.error("Questify rejected a device sync data chunk:", error);
            setStatus("error", error instanceof Error
              ? error.message
              : "A sync data chunk could not be processed.");
          });
          return;
        }
        handleMessage(connection, data);
      } catch (error) {
        console.error("Questify rejected a device sync message:", error);
        const message = error instanceof Error ? error.message : "A sync message could not be processed.";
        setStatus(/will reconnect/i.test(message) ? "reconnecting" : "error", message);
      }
    });
    connection.on("close", () => {
      if (connection._questifyOpenTimeout) clearTimeout(connection._questifyOpenTimeout);
      connection._questifyOpenTimeout = null;
      for (const [transferId, buffer] of chunkBuffers) {
        if (buffer.connection === connection) chunkBuffers.delete(transferId);
      }
      const deviceId = connection._questifyDeviceId;
      if (deviceId) connections.delete(deviceId);
      if (pendingRequest?.connection === connection) pendingRequest = null;
      if (inviteConnection === connection) inviteConnection = null;
      const shouldReconnect = metadata.pairedDevices.length > 0 || Boolean(inviteTokenFromUrl);
      setStatus(shouldReconnect ? "reconnecting" : "ready",
        shouldReconnect
          ? "A device disconnected. Questify will retry automatically while this page is open."
          : "Ready to pair a device.");
      if (shouldReconnect) {
        scheduleReconnect();
      }
    });
    connection.on("error", (error) => {
      if (connection._questifyOpenTimeout) clearTimeout(connection._questifyOpenTimeout);
      connection._questifyOpenTimeout = null;
      console.error("Questify device connection error:", error);
      if (connection._questifyDeviceId) connections.delete(connection._questifyDeviceId);
      setStatus("reconnecting", "A device connection failed. Questify will retry automatically while this page is open.");
      connection.close();
      scheduleReconnect();
    });
    if (knownDevice) {
      connection._questifyDeviceId = knownDevice.deviceId;
      connections.set(knownDevice.deviceId, connection);
    }
  }

  async function receiveChunk(connection, chunk) {
    if (!Number.isSafeInteger(chunk.total) || chunk.total < 1 || chunk.total > 512 ||
        !Number.isSafeInteger(chunk.index) || chunk.index < 0 || chunk.index >= chunk.total ||
        typeof chunk.transferId !== "string" || typeof chunk.data !== "string" ||
        !["json", "gzip-base64"].includes(chunk.encoding || "json")) {
      throw new Error("The other device sent an invalid sync data chunk.");
    }
    const encoding = chunk.encoding || "json";
    let buffer = chunkBuffers.get(chunk.transferId);
    if (!buffer) {
      buffer = {
        total: chunk.total,
        encoding,
        parts: new Array(chunk.total),
        received: 0,
        size: 0,
        connection,
      };
      chunkBuffers.set(chunk.transferId, buffer);
    }
    if (buffer.total !== chunk.total || buffer.encoding !== encoding ||
        buffer.connection !== connection) {
      chunkBuffers.delete(chunk.transferId);
      throw new Error("The other device sent inconsistent sync data chunks.");
    }
    if (buffer.parts[chunk.index] === undefined) {
      buffer.parts[chunk.index] = chunk.data;
      buffer.received += 1;
      buffer.size += new Blob([chunk.data]).size;
    } else if (buffer.parts[chunk.index] !== chunk.data) {
      chunkBuffers.delete(chunk.transferId);
      throw new Error("The other device sent conflicting sync data chunks.");
    }
    if (buffer.size > MAX_SYNC_BYTES) {
      chunkBuffers.delete(chunk.transferId);
      throw new Error("The other device sent more data than Questify can safely sync at once.");
    }
    if (buffer.received === buffer.total) {
      chunkBuffers.delete(chunk.transferId);
      let message;
      try {
        const joined = buffer.parts.join("");
        message = JSON.parse(buffer.encoding === "gzip-base64"
          ? await decompressFromBase64(joined)
          : joined);
      } catch (error) {
        if (error instanceof Error &&
            error.message === "The other device sent more data than Questify can safely sync at once.") {
          throw error;
        }
        connection.close();
        throw new Error("A sync update arrived incomplete. Questify will reconnect and request it again.");
      }
      handleMessage(connection, message);
    }
  }

  function handleMessage(connection, message) {
    if (!message || typeof message !== "object") return;
    if (message.type === "sync-capabilities") {
      connection._questifyCanReceiveGzip =
        message.compression === "gzip" && supportsGzipCompression();
      return;
    }
    if (message.type === "pair-request") {
      if (!pendingInvite || pendingInvite.expiresAt <= Date.now() || message.token !== pendingInvite.token) {
        connection.send({ type: "pair-rejected", reason: "This QR code has expired. Create a new one." });
        connection.close();
        return;
      }
      if (typeof message.deviceId !== "string" ||
          message.deviceId !== connection.peer ||
          message.deviceId.length > 100) {
        connection.send({ type: "pair-rejected", reason: "The pairing device could not be verified." });
        connection.close();
        return;
      }
      pendingRequest = {
        connection,
        deviceId: message.deviceId,
        deviceName: String(message.deviceName || "New device").slice(0, 40),
        peerId: connection.peer,
      };
      setStatus("approval", `${pendingRequest.deviceName} wants to pair. Approve only if you scanned this device's QR code.`);
      return;
    }
    if (message.type === "pair-approved" && connection === inviteConnection) {
      if (typeof message.deviceId !== "string" ||
          message.peerId !== message.deviceId ||
          message.deviceId !== connection.peer ||
          typeof message.sharedKey !== "string") {
        throw new Error("The pairing response from the other device was invalid.");
      }
      inviteTokenFromUrl = null;
      inviteExpiresAt = null;
      stopInviteExpiryTimer();
      sessionStorage.removeItem("questify_sync_invite");
      history.replaceState(history.state, "", `${window.location.pathname}${window.location.hash}`);
      upsertPairedDevice({
        deviceId: message.deviceId,
        peerId: message.peerId,
        name: String(message.deviceName || "Questify device").slice(0, 40),
        sharedKey: message.sharedKey,
        pairedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      });
      connection._questifyPaired = true;
      connection._questifyDeviceId = message.deviceId;
      connections.set(message.deviceId, connection);
      connection.send({ type: "hello", deviceId: metadata.deviceId, sharedKey: message.sharedKey });
      updatePairedConnectionStatus("Device paired. Your Questify progress is syncing now.");
      sendSnapshot(connection);
      return;
    }
    if (message.type === "pair-rejected") {
      inviteTokenFromUrl = null;
      inviteExpiresAt = null;
      stopInviteExpiryTimer();
      sessionStorage.removeItem("questify_sync_invite");
      history.replaceState(history.state, "", `${window.location.pathname}${window.location.hash}`);
      setStatus("error", String(message.reason || "The pairing request was declined."));
      connection.close();
      return;
    }
    if (message.type === "hello") {
      const device = getPairedDevice(message.deviceId);
      if (!device || message.deviceId !== connection.peer ||
          device.peerId !== connection.peer || device.sharedKey !== message.sharedKey) {
        connection.close();
        return;
      }
      connection._questifyPaired = true;
      connection._questifyDeviceId = device.deviceId;
      connections.set(device.deviceId, connection);
      device.lastSeenAt = new Date().toISOString();
      persistMetadata();
      updatePairedConnectionStatus("Connected. Changes sync directly between your devices.");
      sendSnapshot(connection);
      return;
    }
    if (message.kind === "snapshot" && connection._questifyPaired) {
      if (message.deviceId !== connection._questifyDeviceId) {
        throw new Error("The sync snapshot did not match the paired device.");
      }
      const changed = mergeIncomingSnapshot(message, hooks.getState());
      const device = metadata.pairedDevices.find((item) => item.deviceId === connection._questifyDeviceId);
      if (device) device.lastSeenAt = new Date().toISOString();
      persistMetadata();
      if (changed) {
        hooks.applyMergedState();
        broadcastSnapshot();
      }
      updatePairedConnectionStatus(changed
        ? "New progress received and merged."
        : "Connected. Your devices are up to date.");
      return;
    }
    if (message.type === "unpair") {
      metadata.pairedDevices = metadata.pairedDevices.filter((item) => item.deviceId !== message.deviceId);
      persistMetadata();
      connection.close();
    }
  }

  function initialize(options) {
    hooks = options;
    ensureMetadata();
    const query = new URLSearchParams(window.location.search);
    let invite = null;
    if (query.get("syncInvite")) {
      try {
        const parsedInvite = parsePairingInvite(window.location.href);
        invite = parsedInvite.token;
        invitePeerId = parsedInvite.peerId;
        inviteExpiresAt = parsedInvite.expiresAt;
        try {
          sessionStorage.setItem("questify_sync_invite", JSON.stringify(parsedInvite));
        } catch (error) {
          console.error("Could not save the pending device pairing:", error);
        }
      } catch (error) {
        pairingLinkError = true;
        setStatus("error", error.message || "This pairing link is invalid or expired.");
      }
      history.replaceState(history.state, "", `${window.location.pathname}${window.location.hash}`);
    } else {
      try {
        const savedInvite = JSON.parse(sessionStorage.getItem("questify_sync_invite") || "null");
        if (savedInvite?.expiresAt > Date.now() &&
            /^[a-f0-9]{48}$/i.test(savedInvite.token || "") &&
            /^[A-Za-z0-9_-]{1,100}$/.test(savedInvite.peerId || "")) {
          invite = savedInvite.token;
          invitePeerId = savedInvite.peerId;
          inviteExpiresAt = savedInvite.expiresAt;
        } else {
          sessionStorage.removeItem("questify_sync_invite");
          if (savedInvite) {
            pairingLinkError = true;
            setStatus("error", "This pairing QR code is expired or invalid. Ask the other device to create a new one.");
          }
        }
      } catch (error) {
        console.error("Could not restore the pending device pairing:", error);
        sessionStorage.removeItem("questify_sync_invite");
      }
    }
    inviteTokenFromUrl = invite;
    if (inviteTokenFromUrl) startInviteExpiryTimer();
    seedMetadata(hooks.getState());
    recordLocalChanges(hooks.getState());
    if (metadata.pairedDevices.length || inviteTokenFromUrl) {
      startPeer().catch((error) => {
        console.error("Could not start device sync:", error);
      });
    }
  }

  function shouldOpenSyncPage() {
    return Boolean(inviteTokenFromUrl || pairingLinkError);
  }

  function onStateSaved(source) {
    if (!hooks) return;
    recordLocalChanges(source);
  }

  function onExternalStateLoaded(source) {
    if (!hooks || !metadata?.baseline) return;
    recordLocalChanges(source);
  }

  function createInvite() {
    return startPeer().then(() => loadScript(QRCODE_URL, "QRCode")).then(() => {
      if (!peer || !peer.open) throw new Error("The signaling service is not ready yet. Try again in a moment.");
      const token = randomHex(24);
      const expiresAt = Date.now() + INVITE_LIFETIME_MS;
      pendingInvite = { token, expiresAt };
      const url = new URL(window.location.pathname, window.location.origin);
      url.searchParams.set("syncInvite", token);
      url.searchParams.set("syncPeer", metadata.deviceId);
      url.searchParams.set("syncExpires", String(expiresAt));
      const container = document.getElementById("sync-qr-code");
      if (!container) throw new Error("The pairing QR code area is unavailable. Reopen Sync Devices and retry.");
      pairingQrUrl = url.toString();
      setStatus("ready", "QR code ready. Scan it with the other device's camera or Questify's scanner, then approve that device here.");
      startInviteExpiryTimer();
      return true;
    });
  }

  function renderQrCode(QRCode = global.QRCode) {
    if (!pairingQrUrl || !QRCode) return;
    const container = document.getElementById("sync-qr-code");
    if (!container) return;
    container.replaceChildren();
    new QRCode(container, {
      text: pairingQrUrl,
      width: 320,
      height: 320,
      correctLevel: QRCode.CorrectLevel.M,
    });
  }

  async function copyPairingLink() {
    if (!pendingInvite || !pairingQrUrl || pendingInvite.expiresAt <= Date.now()) {
      throw new Error("This pairing link has expired. Create a new QR code to continue.");
    }

    const input = document.getElementById("sync-pairing-url");
    if (!input) throw new Error("The manual pairing link is unavailable. Reopen Sync Devices and retry.");

    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable.");
      await navigator.clipboard.writeText(pairingQrUrl);
      setStatus(status, "Pairing link copied. Open it on your other device before it expires.");
    } catch (error) {
      console.warn("Could not copy the device pairing link:", error);
      setStatus("ready", "The link is selected. Copy it and open it on your other device before it expires.");
      const fallbackInput = document.getElementById("sync-pairing-url");
      fallbackInput?.focus();
      fallbackInput?.select();
    }
  }

  function approveRequest() {
    if (!pendingRequest || !pendingInvite || pendingInvite.expiresAt <= Date.now()) {
      setStatus("error", "This pairing request has expired. Create a new QR code.");
      return;
    }
    const request = pendingRequest;
    const sharedKey = randomHex(32);
    pendingInvite = null;
    pendingRequest = null;
    stopInviteExpiryTimer();
    upsertPairedDevice({
      deviceId: request.deviceId,
      peerId: request.peerId,
      name: request.deviceName,
      sharedKey,
      pairedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    });
    request.connection.send({
      type: "pair-approved",
      deviceId: metadata.deviceId,
      peerId: metadata.deviceId,
      deviceName: getDeviceName(),
      sharedKey,
    });
    request.connection._questifyPaired = true;
    request.connection._questifyDeviceId = request.deviceId;
    connections.set(request.deviceId, request.connection);
    status = "connected";
    statusMessage = `${request.deviceName} is paired. Syncing progress…`;
    sendSnapshot(request.connection);
    notifyUi();
  }

  function rejectRequest() {
    if (!pendingRequest) return;
    pendingRequest.connection.send({ type: "pair-rejected", reason: "The pairing request was declined." });
    pendingRequest.connection.close();
    pendingRequest = null;
    setStatus("ready", "Pairing declined. Your QR code remains available until it expires.");
  }

  function removeDevice(deviceId) {
    const device = getPairedDevice(deviceId);
    if (!device) return;
    const connection = connections.get(deviceId);
    if (connection?.open) {
      connection.send({ type: "unpair", deviceId: metadata.deviceId });
      connection.close();
    }
    connections.delete(deviceId);
    metadata.pairedDevices = metadata.pairedDevices.filter((item) => item.deviceId !== deviceId);
    persistMetadata();
    setStatus(metadata.pairedDevices.length ? "reconnecting" : "ready",
      "Device removed. Remove this device from its Questify Sync Devices page too if it remains listed.");
  }

  function forgetDevice() {
    if (metadata) {
      for (const connection of connections.values()) {
        if (connection.open) {
          connection.send({ type: "unpair", deviceId: metadata.deviceId });
          connection.close();
        }
      }
    }
    connections.clear();
    releaseSyncTab();
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(OWNER_KEY);
    localStorage.removeItem("questify_sync_device_name");
    sessionStorage.removeItem("questify_sync_invite");
    metadata = null;
    peerReady = null;
    pendingInvite = null;
    pendingRequest = null;
    inviteConnection = null;
    inviteTokenFromUrl = null;
    invitePeerId = null;
    inviteExpiresAt = null;
    pairingLinkError = false;
    pairingQrUrl = "";
    setStatus("idle", "This browser has been unpaired. Other devices keep their own saved progress.");
  }

  function retry() {
    connectionRequested = true;
    reconnectAttempt = 0;
    if (reconnectTimeout) clearTimeout(reconnectTimeout);
    reconnectTimeout = null;

    if (peer?.open && !peer.disconnected) {
      const connectedCount = [...connections.values()].filter((connection) => connection.open && connection._questifyPaired).length;
      connectToKnownDevices();
      if (inviteTokenFromUrl && !inviteConnection) startInviteConnection();
      if (metadata.pairedDevices.length && connectedCount < metadata.pairedDevices.length) {
        setStatus("reconnecting", "Trying your paired devices again. Questify will keep retrying automatically.");
        scheduleReconnect(5000);
      } else {
        setStatus(metadata.pairedDevices.length ? "connected" : "ready",
          metadata.pairedDevices.length
            ? "Your paired devices are connected. Progress syncs automatically."
            : "Questify is ready to pair a device.");
      }
      return Promise.resolve();
    }

    if (peer && !peer.destroyed) {
      setStatus("reconnecting", "Trying to restore the signaling connection without replacing this device's ID…");
      if (peer.disconnected) {
        try {
          peer.reconnect();
        } catch (error) {
          console.error("Could not reconnect to the PeerJS signaling service:", error);
        }
      }
      scheduleReconnect(1000);
      return Promise.resolve();
    }

    const connectionAttempt = peerReady || startPeer();
    return connectionAttempt.then(() => {
      reconnectAttempt = 0;
      connectToKnownDevices();
    }).catch((error) => {
      console.error("Manual device sync retry failed:", error);
    });
  }

  function getViewState() {
    ensureMetadata();
    return {
      deviceName: getDeviceName(),
      pairedDevices: metadata.pairedDevices,
      status,
      statusMessage,
      pendingRequest: pendingRequest ? {
        deviceName: pendingRequest.deviceName,
        deviceId: pendingRequest.deviceId,
      } : null,
      inviteExpiresAt: getActiveInviteExpiry(),
      hasInvite: Boolean(inviteTokenFromUrl),
      scannerOpen,
      scannerMessage,
      retrying: status === "reconnecting" || status === "connecting" || Boolean(reconnectTimeout),
      peerReady: Boolean(peer?.open),
      diagnostics: {
        deviceId: metadata.deviceId,
        peerId: peer?.id || null,
        invitePeerId,
        inviteConnectionOpen: Boolean(inviteConnection?.open),
        connectionCount: connections.size,
      },
    };
  }

  function renderPage() {
    const view = getViewState();
    const hasPairingCode = Boolean(view.inviteExpiresAt && !view.hasInvite);
    const statusLabels = {
      connected: "Connected",
      approval: "Approval needed",
      error: "Needs attention",
      reconnecting: "Reconnecting",
      connecting: "Connecting",
      ready: "Ready",
      idle: "Ready",
    };
    const deviceRows = view.pairedDevices.length
      ? view.pairedDevices.map((device) => {
        const connected = Boolean(connections.get(device.deviceId)?.open);
        const retrying = !connected && view.retrying;
        return `
          <li class="device-sync__device">
            <div class="device-sync__device-icon" aria-hidden="true">⌁</div>
            <div class="device-sync__device-copy">
              <strong>${escapeHTML(device.name || "Questify device")}</strong>
              <span>${device.lastSeenAt ? `Last connected ${escapeHTML(new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(device.lastSeenAt)))}` : "Waiting for this device"}</span>
            </div>
            <span class="device-sync__connection ${connected ? "is-connected" : retrying ? "is-retrying" : ""}" aria-label="Connection status">${connected ? "Connected" : retrying ? "Retrying" : "Offline"}</span>
            <button type="button" class="btn-secondary btn-sm" data-sync-remove="${escapeAttribute(device.deviceId)}" aria-label="Remove ${escapeAttribute(device.name || "Questify device")}">Remove</button>
          </li>
        `;
      }).join("")
      : "";

    return `
      <section class="device-sync" aria-labelledby="device-sync-title">
        <header class="device-sync__header">
          <div class="device-sync__header-copy">
            <p class="dashboard-section__eyebrow">YOUR PROGRESS, YOUR DEVICES</p>
            <h2 id="device-sync-title">Sync Devices</h2>
            <p>Pair your phone and computer once. Updates sync when both devices are online, and offline changes catch up when they reconnect.</p>
          </div>
          <div class="device-sync__header-meta">
            <span class="device-sync__status" data-state="${escapeAttribute(view.status)}">
              <span aria-hidden="true"></span>${escapeHTML(statusLabels[view.status] || "Ready")}
            </span>
            <span class="device-sync__paired-count"><strong>${view.pairedDevices.length}</strong> paired ${view.pairedDevices.length === 1 ? "device" : "devices"}</span>
          </div>
        </header>

        ${view.statusMessage ? `<p class="device-sync__message ${view.status === "error" ? "is-error" : ""}" role="status" aria-live="polite">${escapeHTML(view.statusMessage)}</p>` : ""}

        ${view.hasInvite ? `
          <section class="card device-sync__join" aria-labelledby="device-sync-join-title">
            <div class="device-sync__join-icon" aria-hidden="true">↗</div>
            <div class="device-sync__join-copy">
              <p class="dashboard-section__eyebrow">PAIRING REQUEST</p>
              <h3 id="device-sync-join-title">Waiting for approval</h3>
              <p>On the device that displayed the QR code, approve this pairing request to finish connecting.${view.inviteExpiresAt ? ` The request expires in <strong id="sync-invite-countdown">${formatCountdown(view.inviteExpiresAt)}</strong>.` : ""}</p>
            </div>
          </section>
        ` : ""}

        ${view.pendingRequest ? `
          <section class="card device-sync__approval" aria-labelledby="device-sync-approval-title">
            <div class="device-sync__approval-icon" aria-hidden="true">!</div>
            <div class="device-sync__approval-copy">
              <p class="dashboard-section__eyebrow">YOUR APPROVAL IS REQUIRED</p>
              <h3 id="device-sync-approval-title">${escapeHTML(view.pendingRequest.deviceName)} wants to pair</h3>
              <p>Only approve a device you own. Paired devices can sync your habits, check-ins, challenges, notes, and progress.</p>
            </div>
            <div class="device-sync__actions">
              <button type="button" class="btn" data-sync-action="approve">Approve device</button>
              <button type="button" class="btn-secondary" data-sync-action="reject">Decline</button>
            </div>
          </section>
        ` : ""}

        <div class="device-sync__grid">
          <section class="card device-sync__pair-card" aria-labelledby="device-sync-pair-title">
            <div class="device-sync__card-heading">
              <div class="device-sync__step">01</div>
              <div>
                <p class="dashboard-section__eyebrow">SECURE DEVICE PAIRING</p>
                <h3 id="device-sync-pair-title">Add a device</h3>
              </div>
            </div>
            <p class="device-sync__pair-intro">Create a one-time QR code, then scan it from Questify on your other device. You can also scan a code here.</p>

            <div class="device-sync__pair-layout">
              <div class="device-sync__pair-controls">
                <div class="device-sync__this-device">
                  <span class="device-sync__device-icon" aria-hidden="true">⌁</span>
                  <span>
                    <small>THIS DEVICE</small>
                    <strong>${escapeHTML(view.deviceName)}</strong>
                  </span>
                </div>
                <label class="device-sync__label" for="sync-device-name">Device name</label>
                <div class="device-sync__name-row">
                  <input id="sync-device-name" type="text" maxlength="40" value="${escapeAttribute(view.deviceName)}" autocomplete="off">
                  <button type="button" class="btn-secondary btn-sm" data-sync-action="save-name">Save</button>
                </div>
                <div class="device-sync__pair-actions">
                  <button type="button" class="btn device-sync__create" data-sync-action="create-qr">Create pairing QR code</button>
                  <button type="button" class="btn-secondary device-sync__scan" data-sync-action="scan-qr">Scan a code with this device</button>
                </div>
                ${view.scannerOpen ? `
                  <section class="device-sync__scanner" aria-label="Questify QR scanner">
                    <div class="device-sync__scanner-view">
                      <video id="sync-scanner-video" autoplay playsinline muted aria-label="Camera preview for pairing QR code"></video>
                      <span class="device-sync__scanner-guide" aria-hidden="true"></span>
                    </div>
                    <p id="sync-scanner-message" role="status" aria-live="polite">${escapeHTML(view.scannerMessage)}</p>
                    <button type="button" class="btn-secondary btn-sm" data-sync-action="stop-scan">Stop scanning</button>
                  </section>
                ` : ""}
              </div>

              ${view.hasInvite ? "" : `
                <aside class="device-sync__qr-panel" aria-label="Pairing QR code">
                  <div class="device-sync__qr-heading">
                    <strong>${hasPairingCode ? "Ready to scan" : "Your pairing code"}</strong>
                    <span>${hasPairingCode ? `<span class="device-sync__countdown" id="sync-invite-countdown">${formatCountdown(view.inviteExpiresAt)}</span> left` : "10 min expiry"}</span>
                  </div>
                  <div id="sync-qr-code" class="device-sync__qr${hasPairingCode ? " is-ready" : ""}" aria-label="Temporary device pairing QR code">
                    ${hasPairingCode ? "" : `<div class="device-sync__qr-placeholder" aria-hidden="true"><span>⌗</span><strong>Your QR code appears here</strong><small>Create a code to start pairing</small></div>`}
                  </div>
                  <p class="device-sync__qr-caption">${hasPairingCode ? "Scan with Questify on your other device, then approve it here." : "A temporary code is generated only when you choose to pair."}</p>
                </aside>
              `}
            </div>
            <details class="device-sync__manual-link" id="sync-manual-link">
              <summary>Can't scan the QR code?</summary>
              ${hasPairingCode ? `
                <p>Copy this private link and open it on your other device. It expires in <strong class="device-sync__countdown" id="sync-manual-invite-countdown">${formatCountdown(view.inviteExpiresAt)}</strong>.</p>
                <div class="device-sync__manual-link-row">
                  <input id="sync-pairing-url" type="url" value="${escapeAttribute(pairingQrUrl)}" readonly aria-label="Manual device pairing link">
                  <button type="button" class="btn-secondary btn-sm" data-sync-action="copy-link">Copy link</button>
                </div>
              ` : `<p>Create a pairing code to get a temporary link that you can open on your other device.</p>`}
            </details>
          </section>

          <section class="card device-sync__devices-card" aria-labelledby="device-sync-devices-title">
            <div class="device-sync__card-heading">
              <div class="device-sync__step device-sync__step--secondary">02</div>
              <div>
                <p class="dashboard-section__eyebrow">CONNECTED TO YOUR SPACE</p>
                <h3 id="device-sync-devices-title">Paired devices</h3>
              </div>
            </div>
            ${view.pairedDevices.length ? `
              <ul class="device-sync__device-list" aria-label="Paired devices">${deviceRows}</ul>
              <div class="device-sync__devices-footer">
                <p class="device-sync__retry-note">Offline devices reconnect automatically while Questify is open on both devices.</p>
                <button type="button" class="btn-secondary btn-sm" data-sync-action="retry">Reconnect devices</button>
              </div>
            ` : `
              <div class="device-sync__empty">
                <span class="device-sync__empty-icon" aria-hidden="true">⌁</span>
                <strong>No devices paired yet</strong>
                <p>Your other devices will appear here after you approve the first pairing.</p>
              </div>
            `}
          </section>
        </div>

        <section class="device-sync__how" aria-labelledby="device-sync-how-title">
          <div class="device-sync__how-heading">
            <span class="device-sync__how-icon" aria-hidden="true">↔</span>
            <div>
              <strong id="device-sync-how-title">What to expect</strong>
              <p>Your data stays on your devices; pairing controls which devices can exchange it.</p>
            </div>
          </div>
          <div class="device-sync__how-content">
          <div class="device-sync__how-grid">
            <div>
              <span>01</span>
              <strong>Pair with approval</strong>
              <p>Only approve a device you own. Pairing codes expire after ten minutes.</p>
            </div>
            <div>
              <span>02</span>
              <strong>Keep working offline</strong>
              <p>Changes stay on their original device until both devices are open and connected again.</p>
            </div>
            <div>
              <span>03</span>
              <strong>Preferences stay local</strong>
              <p>Themes, notifications, and navigation preferences are set separately on each device.</p>
            </div>
          </div>
          <p class="device-sync__footnote">PeerJS signaling helps browsers find each other; the sync experience depends on both devices being online and their network allowing a peer connection.</p>
          </div>
        </section>
      </section>
    `;
  }

  function attachHandlers() {
    const qrContainer = document.getElementById("sync-qr-code");
    if (pairingQrUrl && global.QRCode && qrContainer && !qrContainer.childElementCount) {
      renderQrCode();
    }
    if (scannerOpen && scannerStream) {
      const video = document.getElementById("sync-scanner-video");
      if (video && video.srcObject !== scannerStream) {
        video.srcObject = scannerStream;
        video.play().catch((error) => {
          if (error?.name === "AbortError") return;
          console.error("Could not start the QR scanner preview:", error);
          scannerMessage = "The camera opened, but its preview could not start. Check your browser's camera settings.";
          const message = document.getElementById("sync-scanner-message");
          if (message) message.textContent = scannerMessage;
        });
      }
    }
    document.querySelectorAll("[data-sync-action]").forEach((button) => {
      button.addEventListener("click", async () => {
        const action = button.dataset.syncAction;
        try {
          if (action === "create-qr") {
            button.disabled = true;
            await createInvite();
          } else if (action === "copy-link") {
            await copyPairingLink();
          } else if (action === "scan-qr") {
            await startScanner();
          } else if (action === "stop-scan") {
            stopScanner();
            scannerMessage = "";
            setStatus(status, "QR scanner closed.");
          } else if (action === "approve") {
            approveRequest();
          } else if (action === "reject") {
            rejectRequest();
          } else if (action === "retry") {
            retry();
          } else if (action === "save-name") {
            saveDeviceName(document.getElementById("sync-device-name")?.value);
            setStatus(status, "This device name is saved.");
          }
        } catch (error) {
          console.error("Device sync action failed:", error);
          setStatus("error", error instanceof Error ? error.message : "Questify couldn't complete that sync action.");
        } finally {
          button.disabled = false;
        }
      });
    });
    document.querySelectorAll("[data-sync-remove]").forEach((button) => {
      button.addEventListener("click", () => {
        const device = getPairedDevice(button.dataset.syncRemove);
        if (!device || !window.confirm(`Remove ${device.name || "this device"} from sync?`)) return;
        removeDevice(device.deviceId);
      });
    });
  }

  global.DeviceSync = {
    initialize,
    shouldOpenSyncPage,
    onStateSaved,
    onExternalStateLoaded,
    renderPage,
    attachHandlers,
    getViewState,
    forgetDevice,
    stopScanner,
  };

  window.addEventListener("pagehide", releaseSyncTab);
  window.addEventListener("pageshow", handlePageShow);
  window.addEventListener("online", resumeDeviceSync);
  document.addEventListener("visibilitychange", handleVisibilityChange);
})();
