// =====================================
// QUESTIFY - Entry Point
// =====================================
//
// Code style conventions used throughout this file:
// - State mutations always go through named functions, never inline
// - Every state mutation ends with saveState() (directly or via a
//   caller that batches multiple changes into one save)
// - Views are pure functions of `state` - they read, never mutate
// - UI-only state (not persisted) lives in top-level `let` variables,
//   reset in navigateTo() when leaving a view that used them
// - Shared logic (e.g. "completed challenges") lives in one helper,
//   never duplicated inline across views/badges
// - Magic numbers live in CONFIG, not scattered as raw literals
//
// -------------------------------------
// Questify - Entry Point
// -------------------------------------

const appRoot = document.getElementById("app");
const mainEl = document.querySelector(".app-main");
let dashboardFabPosition = null;
let dashboardFabResizeObserver = null;

if (!appRoot || !mainEl) {
  console.error("Fatal: required app containers not found in HTML.");
}

function syncAppFloatingWidgetNote() {
  const widget = getFloatingWidget("note");
  if (widget?.ownerId !== appWindowId || widget.mode !== "app") return;
  const pinnedNote = widget.kind === "saved"
    ? state.notes.find((item) => item.id === widget.id)
    : null;
  const label = document.querySelector(".app-floating-note .app-floating-widget__header label");
  if (label && pinnedNote) label.textContent = pinnedNote.title || "STICKY NOTE";
  const input = document.getElementById(
    widget.kind === "session" ? "floating-session-note-content" : "floating-saved-note-content"
  );
  if (!input || document.activeElement === input) return;
  if (widget.kind === "session") {
    input.value = getActiveLockIn()?.sessionNote || "";
    return;
  }
  const note = state.notes.find((item) => item.id === widget.id);
  if (note) input.value = note.content;
}

// -------------------------------------
// State: single source of truth
// -------------------------------------
const STORAGE_KEY = "questify_state";
const LEGAL_POLICY_VERSION = "1.3";
const initialUrlParams = new URLSearchParams(window.location.search);
const isLockInFocusWindow = initialUrlParams.get("focus") === "lockin";
const stickyNoteWindowId = initialUrlParams.get("note");
const isStickyNoteWindow = Boolean(stickyNoteWindowId);
const isLockInTimerWindow = initialUrlParams.get("timer") === "lockin";
const sessionNoteWindowId = initialUrlParams.get("session-note");
const isSessionNoteWindow = Boolean(sessionNoteWindowId);
const floatingPopupId = initialUrlParams.get("floating-window");
const isFloatingPopupWindow = Boolean(floatingPopupId);
const FLOATING_WIDGETS_STORAGE_KEY = "questify_floating_widgets";
const FLOATING_POPUP_INDEX_KEY = "questify_floating_popup_ids";
const FLOATING_POPUP_KEY_PREFIX = "questify_floating_popup_";
const UPDATE_REMINDER_STORAGE_KEY = "questify_update_prompt_dismissed_at";
const UPDATE_REMINDER_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const appWindowId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const lockInStateChannel = "BroadcastChannel" in window
  ? new BroadcastChannel("questify-lockin-state")
  : null;
let floatingWidgetHeartbeatId = null;
let appUpdatePrompt = null;
let appUpdateRegistration = null;
let shouldReloadForAppUpdate = false;
let appUpdateActivationTimeoutId = null;
let appUpdateCheckIntervalId = null;
let appUpdateReminderIntervalId = null;
let lastBackgroundUpdateCheckAt = 0;

// -------------------------------------
// App-wide configuration constants
// (centralizing "magic numbers" so they're easy to find/tune)
// -------------------------------------
const CONFIG = {
  TOAST_DURATION_MS: 3000,
  SEARCH_DEBOUNCE_MS: 200,
  MAX_NOTIFICATIONS: 20,
  XP_PER_LEVEL_MULTIPLIER: 100,
  DEFAULT_DAILY_GOAL: 3,
  PULL_REFRESH_THRESHOLD_PX: 84,
  HABIT_XP_REWARDS: Object.freeze({ easy: 5, medium: 10, hard: 15 }),
};

// Preserve the old reconstructed amount for saved check-ins without ledger entries.
const LEGACY_HABIT_XP_REWARD = 5;

const APP_THEMES = [
  { id: "midnight", name: "Midnight", description: "Quiet charcoal with cool slate accents", color: "#0d141b", swatches: ["#0d141b", "#92b0c5", "#526e83"] },
  { id: "sunset", name: "Sunset", description: "Rounded, warm and playful", color: "#fff1e6", swatches: ["#fff1e6", "#fb8b68", "#a94e37"] },
  { id: "ocean", name: "Ocean", description: "Crisp coastal glass", color: "#071b2c", swatches: ["#071b2c", "#38bdf8", "#0f6b8f"] },
  { id: "aurora", name: "Aurora", description: "Liquid glass in cool sky and sea-glass tones", color: "#eaf3fa", swatches: ["#eaf3fa", "#62c2da", "#286b9b"] },
  { id: "forest", name: "Forest", description: "Warm earth, olive, and leaf green", color: "#f3f1e5", swatches: ["#f3f1e5", "#98aa60", "#536b34"] },
  { id: "lavender", name: "Lavender", description: "Liquid glass in a dreamy violet dusk", color: "#1d1830", swatches: ["#1d1830", "#c4a7ff", "#7251b5"] },
];

function getDefaultState() {
  return {
    user: {
      name: "",
      xp: 0,
      level: 1,
      streak: 0,
      lastCompletedDate: null,
      isOnboarded: false,
      hasSeenTour: false,
      hasCompletedTour: false,
      hasSeenFirstStepWelcome: false,
      dailyGoal: CONFIG.DEFAULT_DAILY_GOAL,
    },
    challenges: [],
    habits: [],
    habitXpLedger: [],
    notes: [],
    legalAcceptance: null,
    unlockedBadgeIds: [],
    notifications: [],
    monthlySummaries: [],
    preferences: {
      theme: "midnight",
    fontFamily: "theme",
    textSize: "standard",
    weekStart: "sunday",
    habitAnalyticsExpanded: null,
      soundEnabled: true,
      hapticsEnabled: true,
      remindersEnabled: false,
      remindersBackgroundEnabled: false,
      lastReminderDate: null,
      blockNotificationsDuringLockIn: false,
      automaticLockInBreaksEnabled: true,
      allowPastHabitEdits: false,
      floatingWindowsTransparent: false,
      lastLockInDuration: 60,
      lockInNote: "",
      lockInNoteColor: "#fff1a8",
      sidebarCollapsed: false,
      navigationMode: "auto",
      navigationModeVersion: 2,
    },
  };
}

let state = getDefaultState();

// -------------------------------------
// Persistence: save/load from localStorage
// -------------------------------------
function getFloatingWidgets() {
  try {
    const stored = JSON.parse(localStorage.getItem(FLOATING_WIDGETS_STORAGE_KEY) || "{}");
    return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  } catch (error) {
    console.error("Could not read floating widget state:", error);
    return {};
  }
}

function getFloatingWidget(kind) {
  const widget = getFloatingWidgets()[kind];
  if (!widget || typeof widget !== "object" ||
      !Number.isFinite(widget.expiresAt) || widget.expiresAt <= Date.now()) return null;
  return widget;
}

function isLockInTimerPinned() {
  const active = getActiveLockIn();
  const widget = getFloatingWidget("timer");
  return Boolean(active && widget && widget.id === active.id);
}

function ownsFloatingWidget(kind, mode = null) {
  const widget = getFloatingWidget(kind);
  return Boolean(widget && widget.ownerId === appWindowId && (!mode || widget.mode === mode));
}

function saveFloatingWidgets(widgets) {
  try {
    localStorage.setItem(FLOATING_WIDGETS_STORAGE_KEY, JSON.stringify(widgets));
    lockInStateChannel?.postMessage({ type: "floating-widgets-updated" });
  } catch (error) {
    console.error("Could not save floating widget state:", error);
    showToast("Questify could not save the floating window state.");
  }
}

function setFloatingWidget(kind, details) {
  const widgets = getFloatingWidgets();
  if (!details) {
    delete widgets[kind];
  } else {
    widgets[kind] = {
      ...details,
      ownerId: appWindowId,
      expiresAt: Date.now() + 120000,
    };
  }
  saveFloatingWidgets(widgets);

  if (details && !floatingWidgetHeartbeatId) {
    floatingWidgetHeartbeatId = setInterval(() => {
      const currentWidgets = getFloatingWidgets();
      let changed = false;
      Object.keys(currentWidgets).forEach((widgetKind) => {
        const widget = currentWidgets[widgetKind];
        if (widget?.ownerId === appWindowId && widget.expiresAt - Date.now() < 90000) {
          widget.expiresAt = Date.now() + 120000;
          changed = true;
        }
      });
      if (changed) saveFloatingWidgets(currentWidgets);
    }, 30000);
  } else if (!details && floatingWidgetHeartbeatId &&
      !Object.values(getFloatingWidgets()).some((widget) => widget?.ownerId === appWindowId)) {
    clearInterval(floatingWidgetHeartbeatId);
    floatingWidgetHeartbeatId = null;
  }
}

function clearOwnedFloatingWidgets() {
  if (floatingWidgetHeartbeatId) clearInterval(floatingWidgetHeartbeatId);
  floatingWidgetHeartbeatId = null;
  const widgets = getFloatingWidgets();
  let changed = false;
  Object.keys(widgets).forEach((kind) => {
    if (widgets[kind]?.ownerId === appWindowId) {
      delete widgets[kind];
      changed = true;
    }
  });
  if (changed) saveFloatingWidgets(widgets);
}

window.addEventListener("pagehide", clearOwnedFloatingWidgets);

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    window.__questifyState = state;
    try {
      window.DeviceSync?.onStateSaved(state);
    } catch (syncError) {
      console.error("Could not update the device sync record:", syncError);
    }
    lockInStateChannel?.postMessage({ type: "state-updated" });
    return true;
  } catch (err) {
    console.error("Failed to save state:", err);
    return false;
  }
}

function initializeDeviceSync() {
  if (!isOnboarded() || !isCurrentPolicyAccepted() || !window.DeviceSync) return;
  try {
    window.DeviceSync.initialize({
      getState: () => state,
      calculateLevel,
      applyMergedState: () => {
        state.habits = (state.habits || []).map((habit) => ({
          ...habit,
          completedDatesRecordedOn: normalizeHabitRecordedOnMap(habit),
        }));
        checkBadges({ skipSave: true });
        saveState();
        applyTheme();
        if (currentView && currentView !== "login" && currentView !== "consent") renderView();
      },
      onUiChange: () => {
        if (currentView === "sync") renderView();
      },
    });
  } catch (error) {
    console.error("Could not initialize device sync:", error);
  }
}

function normalizeHabitRecordedOnMap(habit) {
  const savedRecordedOn = habit.completedDatesRecordedOn &&
    typeof habit.completedDatesRecordedOn === "object" &&
    !Array.isArray(habit.completedDatesRecordedOn)
    ? habit.completedDatesRecordedOn
    : {};
  const recordedOn = {};
  (Array.isArray(habit.completedDates) ? habit.completedDates : []).forEach((date) => {
    if (!isValidDateString(date)) return;
    if (typeof savedRecordedOn[date] === "string" && isValidDateString(savedRecordedOn[date])) {
      recordedOn[date] = savedRecordedOn[date];
      return;
    }
    const recordedAt = habit.completedDatesRecordedAt?.[date];
    if (typeof recordedAt !== "string") return;
    const recordedDate = new Date(recordedAt);
    if (Number.isFinite(recordedDate.getTime())) {
      recordedOn[date] = formatLocalDateString(recordedDate);
    }
  });
  return recordedOn;
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const savedState = JSON.parse(raw);
      const defaultState = getDefaultState();  // Call once for efficiency
      const savedTheme = savedState.preferences?.theme;
      const migratedTheme = savedTheme === "dark"
        ? "midnight"
        : savedTheme === "light"
        ? "aurora"
        : savedTheme;
      state = {
        ...defaultState,
        ...savedState,
        challenges: Array.isArray(savedState.challenges)
          ? savedState.challenges
              .filter((challenge) => challenge && typeof challenge === "object")
              .map((challenge) => ({ ...challenge }))
          : defaultState.challenges,
        notes: Array.isArray(savedState.notes)
          ? savedState.notes
              .filter((note) => note && typeof note === "object")
              .map((note) => ({
                id: typeof note.id === "string" ? note.id : generateId(),
                title: (typeof note.title === "string" ? note.title : "Untitled note").slice(0, 80),
                content: (typeof note.content === "string" ? note.content : "").slice(0, 2000),
                contentHtml: typeof note.contentHtml === "string" ? sanitizeStickyNoteHtml(note.contentHtml) : "",
                screenshotDataUrl: typeof note.screenshotDataUrl === "string" &&
                  note.screenshotDataUrl.length <= STICKY_NOTE_SCREENSHOT_MAX_LENGTH &&
                  /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(note.screenshotDataUrl)
                  ? note.screenshotDataUrl
                  : "",
                color: /^#[0-9a-f]{6}$/i.test(note.color || "") ? note.color : "#fff1a8",
                favorite: Boolean(note.favorite),
                createdAt: typeof note.createdAt === "string" ? note.createdAt : new Date().toISOString(),
                updatedAt: typeof note.updatedAt === "string" ? note.updatedAt : new Date().toISOString(),
              }))
          : [],
        legalAcceptance: savedState.legalAcceptance && typeof savedState.legalAcceptance === "object"
          ? {
              policyVersion: typeof savedState.legalAcceptance.policyVersion === "string"
                ? savedState.legalAcceptance.policyVersion
                : "",
              acceptedAt: typeof savedState.legalAcceptance.acceptedAt === "string"
                ? savedState.legalAcceptance.acceptedAt
                : "",
            }
          : null,
        habits: Array.isArray(savedState.habits)
          ? savedState.habits
              .filter((habit) => habit && typeof habit === "object")
              .map((habit) => ({
                ...habit,
                id: typeof habit.id === "string" ? habit.id : generateId(),
                title: typeof habit.title === "string" ? habit.title : "",
                description: typeof habit.description === "string" ? habit.description : "",
                difficulty: ["easy", "medium", "hard"].includes(habit.difficulty) ? habit.difficulty : "medium",
                category: getHabitCategoryId(habit.category),
                createdDate: /^\d{4}-\d{2}-\d{2}$/.test(habit.createdDate || "")
                  ? habit.createdDate
                  : typeof habit.createdAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(habit.createdAt)
                  ? habit.createdAt.slice(0, 10)
                  : getTodayDateString(),
                completedDates: Array.isArray(habit.completedDates)
                  ? [...new Set(habit.completedDates.filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)))]
                  : [],
                completedDatesRecordedOn: normalizeHabitRecordedOnMap(habit),
                xpAwardedDates: Array.isArray(habit.xpAwardedDates)
                  ? [...new Set(habit.xpAwardedDates.filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)))]
                  : [],
                archived: Boolean(habit.archived),
                templateIds: Array.isArray(habit.templateIds)
                  ? [...new Set(habit.templateIds.filter((templateId) =>
                      typeof templateId === "string" && templateId.length <= 60
                    ))]
                  : [],
              }))
          : defaultState.habits,
        monthlySummaries: Array.isArray(savedState.monthlySummaries)
          ? savedState.monthlySummaries
              .filter((summary) =>
                summary && /^\d{4}-(0[1-9]|1[0-2])$/.test(summary.id || "") &&
                summary.startDate === `${summary.id}-01` &&
                isValidDateString(summary.startDate) && isValidDateString(summary.endDate)
              )
              .map((summary) => ({
                ...summary,
                habits: Array.isArray(summary.habits)
                  ? summary.habits.filter((habit) =>
                      habit && typeof habit.habitId === "string" &&
                      typeof habit.title === "string" &&
                      Number.isFinite(habit.percent) &&
                      Number.isFinite(habit.completed) &&
                      Number.isFinite(habit.expected)
                    )
                  : [],
                habitCheckins: Number.isFinite(summary.habitCheckins) ? summary.habitCheckins : 0,
                expectedHabitCheckins: Number.isFinite(summary.expectedHabitCheckins)
                  ? summary.expectedHabitCheckins
                  : 0,
                habitPercent: Number.isFinite(summary.habitPercent) ? summary.habitPercent : 0,
                challengeCount: Number.isFinite(summary.challengeCount) ? summary.challengeCount : 0,
                lockInCount: Number.isFinite(summary.lockInCount) ? summary.lockInCount : 0,
                totalWins: Number.isFinite(summary.totalWins) ? summary.totalWins : 0,
              }))
          : [],
        notifications: Array.isArray(savedState.notifications) ? savedState.notifications : [],
        habitXpLedger: Array.isArray(savedState.habitXpLedger)
          ? savedState.habitXpLedger.filter((entry) =>
              entry && typeof entry.habitId === "string" &&
              /^\d{4}-\d{2}-\d{2}$/.test(entry.date) &&
              Number.isFinite(entry.amount) && entry.amount > 0
            )
          : (Array.isArray(savedState.habits) ? savedState.habits : []).flatMap((habit) =>
              (Array.isArray(habit?.xpAwardedDates) ? habit.xpAwardedDates : [])
                .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
                .map((date) => ({
                  id: `${habit.id || "legacy"}:${date}`,
                  habitId: typeof habit.id === "string" ? habit.id : "legacy",
                  habitTitle: typeof habit.title === "string" ? habit.title : "Habit",
                  date,
                  amount: LEGACY_HABIT_XP_REWARD,
                }))
            ),
        user: {
          ...defaultState.user,
          ...savedState.user,
          hasCompletedTour: Boolean(savedState.user?.hasCompletedTour ?? savedState.user?.hasSeenTour),
          hasSeenFirstStepWelcome: Boolean(
            savedState.user?.hasSeenFirstStepWelcome || savedState.challenges?.length > 0
          ),
        },
        preferences: {
          ...defaultState.preferences,
          ...savedState.preferences,
          fontFamily: ["theme", "system", "rounded", "serif"].includes(savedState.preferences?.fontFamily)
            ? savedState.preferences.fontFamily
            : defaultState.preferences.fontFamily,
          textSize: ["small", "standard", "large"].includes(savedState.preferences?.textSize)
            ? savedState.preferences.textSize
            : defaultState.preferences.textSize,
          weekStart: ["sunday", "monday"].includes(savedState.preferences?.weekStart)
            ? savedState.preferences.weekStart
            : defaultState.preferences.weekStart,
          habitAnalyticsExpanded: typeof savedState.preferences?.habitAnalyticsExpanded === "boolean"
            ? savedState.preferences.habitAnalyticsExpanded
            : defaultState.preferences.habitAnalyticsExpanded,
          remindersBackgroundEnabled: Boolean(savedState.preferences?.remindersBackgroundEnabled),
          automaticLockInBreaksEnabled: savedState.preferences?.automaticLockInBreaksEnabled !== false,
          allowPastHabitEdits: Boolean(savedState.preferences?.allowPastHabitEdits),
          floatingWindowsTransparent: Boolean(savedState.preferences?.floatingWindowsTransparent),
          navigationMode: savedState.preferences?.navigationMode === "sidebar"
            ? "sidebar"
            : savedState.preferences?.navigationMode === "bottom" &&
                savedState.preferences?.navigationModeVersion === 2
              ? "bottom"
              : "auto",
          navigationModeVersion: 2,
          lastLockInDuration: Math.min(240, Math.max(1, Number(savedState.preferences?.lastLockInDuration) || defaultState.preferences.lastLockInDuration)),
          lockInNote: typeof savedState.preferences?.lockInNote === "string"
            ? savedState.preferences.lockInNote.slice(0, 500)
            : defaultState.preferences.lockInNote,
          lockInNoteColor: /^#[0-9a-f]{6}$/i.test(savedState.preferences?.lockInNoteColor || "")
            ? savedState.preferences.lockInNoteColor
            : defaultState.preferences.lockInNoteColor,
          theme: APP_THEMES.some((theme) => theme.id === migratedTheme)
            ? migratedTheme
            : defaultState.preferences.theme,
        },
      };
      const legacyNote = state.preferences.lockInNote;
      if (legacyNote.trim() && !state.notes.some((note) => note.id === "legacy-lockin-note")) {
        state.notes.unshift({
          id: "legacy-lockin-note",
          title: "Lock In note",
          content: legacyNote,
          color: state.preferences.lockInNoteColor,
          favorite: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      }
      state.preferences.lockInNote = "";
      console.log("Loaded existing state from localStorage.");
    } else {
      state = getDefaultState();
      console.log("No saved state found. Using default state.");
    }
  } catch (err) {
    console.error("Failed to load state, falling back to default:", err);
    state = getDefaultState();
  }
  window.__questifyState = state;
}

window.__questifyState = state;

// -------------------------------------
// UI-only state (not persisted)
// -------------------------------------
let currentView = "dashboard";
let isEditingName = false;
let profileSummaryMonth = null;
let monthlySummaryCheckIntervalId = null;
let searchQuery = "";
let statusFilter = "all"; // "all" | "active" | "completed" | "archived"
let dueFilter = "all"; // "all" | "today" | "week" - which challenges show by scheduled date
let isConfirmingReset = false;
let isConfirmingLogout = false;
let tourStep = 0; // current onboarding tour step
let tourTargetView = "dashboard";
let isTourActive = false;
let badgeFilter = null;
const mobileDisclosureState = Object.create(null);
let lockInIntervalId = null; // ticks the active Lock In session's live timer
let dayDetailDate = null; // "YYYY-MM-DD" of the weekly-view day whose detail modal is open, or null
let calendarSelectedDate = getTodayDateString();
let calendarViewMode = "month";
let habitAnalyticsPeriod = "week";
let editingHabitId = null;
let editingChallengeId = null;
let confirmingHabitDeleteId = null;
let confirmingChallengeDeleteSeriesId = null;
let isSidebarCollapsed = false;
let isMobileNavigationOpen = false;
let lockInPictureInPictureWindow = null;
let pictureInPictureRequest = null;
let pictureInPictureRequestedSize = null;
let floatingPictureInPictureWindow = null;
let pictureInPictureItems = [];
const PICTURE_IN_PICTURE_MIN_SIZE = { width: 300, height: 320 };

function isMobileViewport() {
  return window.matchMedia("(max-width: 767.98px)").matches;
}

function getMobileDisclosureAttributes(key, mobileDefaultOpen = false) {
  const hasMemoryChoice = Object.prototype.hasOwnProperty.call(mobileDisclosureState, key);
  const hasPersistedHabitAnalyticsChoice = key === "habits-analytics" &&
    typeof state.preferences.habitAnalyticsExpanded === "boolean";
  const isOpen = hasMemoryChoice
    ? mobileDisclosureState[key]
    : hasPersistedHabitAnalyticsChoice
      ? state.preferences.habitAnalyticsExpanded
      : !isMobileViewport() || mobileDefaultOpen;
  return `data-mobile-disclosure="${key}"${isOpen ? " open" : ""}`;
}

document.addEventListener("toggle", (event) => {
  const details = event.target;
  if (!(details instanceof HTMLDetailsElement) || !details.dataset.mobileDisclosure) return;
  const key = details.dataset.mobileDisclosure;
  const wasUserToggled = details.dataset.userToggled === "true";
  delete details.dataset.userToggled;
  mobileDisclosureState[key] = details.open;
  if (key === "habits-analytics" && wasUserToggled) {
    state.preferences.habitAnalyticsExpanded = details.open;
    saveState();
  }
}, true);

document.addEventListener("click", (event) => {
  const summary = event.target instanceof Element
    ? event.target.closest(".habit-analytics-disclosure > summary")
    : null;
  const details = summary?.parentElement;
  if (details instanceof HTMLDetailsElement) {
    details.dataset.userToggled = "true";
  }
}, true);

document.addEventListener("click", (event) => {
  const target = event.target instanceof Element
    ? event.target.closest("[data-badge-filter]")
    : null;
  if (!target) return;
  if (!["unlocked", "next", "all"].includes(target.dataset.badgeFilter)) {
    console.error("Cannot filter badges with an unsupported view.", target.dataset.badgeFilter);
    return;
  }
  badgeFilter = target.dataset.badgeFilter;
  renderView();
});

function getLockInSyncSignature() {
  const active = getActiveLockIn();
  return JSON.stringify([
    active?.id || null,
    active?.isPaused || false,
    active?.targetMinutes || 0,
    active?.completed || false,
    active?.title || "",
  ]);
}

function getNotesSyncSignature() {
  const active = getActiveLockIn();
  return JSON.stringify([
    state.notes,
    active?.sessionNote || "",
    active?.sessionNoteColor || "",
    active?.savedNoteId || "",
  ]);
}

function getHabitSyncSignature() {
  return JSON.stringify([
    state.habits,
    state.habitXpLedger,
    state.user.xp,
    state.user.level,
    state.user.streak,
  ]);
}

function handleLockInStateSync() {
  const previousSignature = getLockInSyncSignature();
  const previousNotesSignature = getNotesSyncSignature();
  const previousHabitSignature = getHabitSyncSignature();
  const noteIsFocused = document.activeElement?.matches(
    "#lockin-note-input, [data-floating-note-content], [data-note-content], [data-note-title]"
  );
  const editorIsFocused = document.activeElement?.matches(
    "input:not([type='button']):not([type='submit']), textarea, select, [contenteditable='true']"
  );
  loadState();
  window.DeviceSync?.onExternalStateLoaded(state);
  window.__questifyState = state;
  applyTheme();
  const sessionChanged = previousSignature !== getLockInSyncSignature();
  const notesChanged = previousNotesSignature !== getNotesSyncSignature();
  const habitsChanged = previousHabitSignature !== getHabitSyncSignature();
  syncSessionNotePictureInPicture();
  syncSavedNotePictureInPicture();
  if (isFloatingPopupWindow) {
    if (editorIsFocused) {
      syncFloatingPopupEditors();
      if (floatingPictureInPictureWindow && !floatingPictureInPictureWindow.closed) {
        syncFloatingPopupEditors(floatingPictureInPictureWindow.document);
      }
    } else {
      renderFloatingPopupContents();
    }
    return;
  }
  if (habitsChanged && !editorIsFocused && ["dashboard", "calendar", "habits"].includes(currentView)) {
    renderView();
    return;
  }
  if (!noteIsFocused && (
    isLockInFocusWindow ||
    isStickyNoteWindow ||
    isLockInTimerWindow ||
    isSessionNoteWindow ||
    (sessionChanged && ["challenges", "dashboard", "lockin"].includes(currentView)) ||
    (notesChanged && currentView === "notes")
  )) {
    renderView();
  } else {
    syncSessionNoteInput();
  }
}

lockInStateChannel?.addEventListener("message", (event) => {
  if (event.data?.type === "floating-widgets-updated") {
    if (isLockInFocusWindow || isStickyNoteWindow || isLockInTimerWindow ||
        isSessionNoteWindow || ["challenges", "lockin"].includes(currentView)) {
      renderView();
    }
    return;
  }
  handleLockInStateSync();
});
window.addEventListener("storage", (event) => {
  if (event.key === STORAGE_KEY) {
    handleLockInStateSync();
    return;
  }
  if (isFloatingPopupWindow && event.key === getFloatingPopupStorageKey(floatingPopupId)) {
    if (!event.newValue) clearFloatingPopupSession(floatingPopupId);
    renderFloatingPopupContents();
  }
  if (event.key === FLOATING_POPUP_INDEX_KEY) {
    updateLockInPictureInPictureButton();
    updateSessionNotePictureInPictureButton();
    updateSavedNotePictureInPictureButton();
  }
});

// Singleton debounced functions to prevent memory leaks
let debouncedSearchRerender = null;

// Track which handlers have been attached to prevent duplicate event listeners
const attachedHandlers = {
  dashboard: false,
  challenges: false,
  calendar: false,
  profile: false,
  settings: false,
  tour: false,
  login: false,
  notifBell: false,
};

// -------------------------------------
// PWA install state (not persisted - browser/session only)
// -------------------------------------
let deferredInstallPrompt = null; // captured "beforeinstallprompt" event, if supported
let isAppInstalled = false;
let isAppInstallPending = false;
let isConfirmingAppInstall = false;

// These browser events can fire at any point in the page's life, independent
// of our app's own init()/auth flow, so they're registered here at top level
// (same pattern as the nav button/popstate listeners further down) rather
// than inside init(). Both are pure additions - neither touches state,
// localStorage, or any existing app logic.
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  if (currentView === "settings") renderView(); // reflect availability immediately if already on Settings
});

window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  isAppInstalled = true;
  isAppInstallPending = false;
  if (currentView === "settings") renderView();
  showToast("Questify is installed and ready.", "success");
});

// -------------------------------------
// Auth (mock/local)
// -------------------------------------
function isOnboarded() {
  return Boolean(state.user.isOnboarded && state.user.name.trim());
}

function completeOnboarding(name) {
  state.user.name = name.trim();
  state.user.isOnboarded = true;
  saveState();
  initializeDeviceSync();
}

function acceptCurrentPolicies() {
  state.legalAcceptance = {
    policyVersion: LEGAL_POLICY_VERSION,
    acceptedAt: new Date().toISOString(),
  };
  saveState();
  ensureMonthlySummaryArchive();
  startMonthlySummaryChecks();
  loadAnalyticsAfterConsent();
  initializeDeviceSync();
  navigateTo(isOnboarded()
    ? (window.DeviceSync?.shouldOpenSyncPage() ? "sync" : "dashboard")
    : "login");
}

function logout() {
  window.DeviceSync?.forgetDevice();
  const legalAcceptance = state.legalAcceptance;
  state = getDefaultState();
  state.legalAcceptance = legalAcceptance;
  saveState();
  isConfirmingLogout = false;
  navigateTo("login");
}

function toggleHeaderVisibility() {
  const headerEl = document.getElementById("app-header");
  if (!headerEl) return;
  headerEl.classList.toggle("is-hidden", ["login", "consent"].includes(currentView));
}

// -------------------------------------
// Theme
// -------------------------------------
const DISPLAY_FONT_STACKS = {
  system: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  rounded: '"Trebuchet MS", "Arial Rounded MT Bold", system-ui, sans-serif',
  serif: 'Georgia, "Times New Roman", serif',
};
const TEXT_SIZE_PERCENTAGES = { small: 90, standard: 100, large: 112 };

function applyDisplayPreferences(root = document.documentElement) {
  const fontStack = DISPLAY_FONT_STACKS[state.preferences.fontFamily];
  if (fontStack) {
    root.style.setProperty("--font-family", fontStack);
    root.style.setProperty("--font-display", fontStack);
  } else {
    root.style.removeProperty("--font-family");
    root.style.removeProperty("--font-display");
  }
  const percentage = TEXT_SIZE_PERCENTAGES[state.preferences.textSize] || 100;
  root.style.fontSize = percentage === 100 ? "" : `${percentage}%`;
}

function applyTheme() {
  const activeTheme = APP_THEMES.some((theme) => theme.id === state.preferences.theme)
    ? state.preferences.theme
    : "midnight";
  document.documentElement.setAttribute("data-theme", activeTheme);
  applyDisplayPreferences();
  if (lockInPictureInPictureWindow && !lockInPictureInPictureWindow.closed) {
    lockInPictureInPictureWindow.document.documentElement.dataset.theme = activeTheme;
    applyDisplayPreferences(lockInPictureInPictureWindow.document.documentElement);
  }
  const themeColorMeta = document.querySelector('meta[name="theme-color"]');
  if (themeColorMeta) {
    themeColorMeta.content = APP_THEMES.find((theme) => theme.id === activeTheme).color;
  }
}

function setTheme(themeId) {
  if (!APP_THEMES.some((theme) => theme.id === themeId)) {
    console.error(`Cannot apply unknown theme: "${themeId}".`);
    return;
  }
  state.preferences.theme = themeId;
  saveState();
  applyTheme();
  renderView();
}

function getReminderPermissionMessage() {
  if (typeof Notification === "undefined") {
    return "Browser notifications are not supported here.";
  }
  if (Notification.permission === "denied") {
    return "Blocked by your browser. Change this site's notification permission in browser settings.";
  }
  if (Notification.permission === "granted") {
    return state.preferences.remindersBackgroundEnabled
      ? "System notifications are allowed. App-closed daily reminders depend on browser support and may not arrive at an exact time."
      : "System notifications are allowed while Questify is running. App-closed daily reminders are best-effort on supported browsers.";
  }
  return "Turning this on asks your browser for permission before any reminder is sent.";
}

// -------------------------------------
// Reset all data
// -------------------------------------
function resetAllData() {
  window.DeviceSync?.forgetDevice();
  const nameBackup = state.user.name;
  const legalAcceptance = state.legalAcceptance;
  state = getDefaultState();
  state.user.name = nameBackup;
  state.user.isOnboarded = true;
  state.legalAcceptance = legalAcceptance;
  saveState();
  applyTheme();
  isConfirmingReset = false;
  isConfirmingLogout = false;
  renderView();
  showToast("All data has been reset.");
}

// -------------------------------------
// PWA install: detection helpers
// -------------------------------------
function isRunningStandalone() {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    window.navigator.standalone === true // iOS Safari's own flag
  );
}

function getManualInstallInstructions() {
  const userAgent = window.navigator.userAgent || "";
  const isIOS = /iPad|iPhone|iPod/i.test(userAgent) ||
    (window.navigator.platform === "MacIntel" && window.navigator.maxTouchPoints > 1);

  if (isIOS) {
    return {
      description: "Add Questify to your Home Screen from your browser's Share menu.",
      steps: [
        "Tap the Share button in your browser.",
        "Choose Add to Home Screen. Scroll the menu if you don't see it.",
        "Tap Add to confirm.",
      ],
    };
  }

  if (/Android/i.test(userAgent)) {
    return {
      description: "Use your browser menu to add Questify to your phone.",
      steps: [
        "Open the browser menu (⋮).",
        "Tap Install app or Add to Home screen.",
        "Confirm by tapping Install or Add.",
      ],
    };
  }

  return {
    description: "Use your browser menu to install Questify on this device.",
    steps: [
      "Open the browser menu.",
      "Choose Install Questify or Install app.",
      "Confirm the browser's installation prompt.",
    ],
  };
}

// -------------------------------------
// PWA install: Settings section markup
// -------------------------------------
function renderInstallSection() {
  const hasNativeInstallPrompt = Boolean(deferredInstallPrompt);
  const manualInstall = hasNativeInstallPrompt ? null : getManualInstallInstructions();

  if (isRunningStandalone() || isAppInstalled) {
    return `
      <div class="settings-section card">
        <div class="settings-row">
          <div>
            <div>Install Questify</div>
            <div class="text-muted">Questify is installed on this device.</div>
          </div>
        </div>
      </div>
    `;
  }

  if (isAppInstallPending) {
    return `
      <div class="settings-section card">
        <div class="settings-row">
          <div>
            <div>Install Questify</div>
            <div class="text-muted">Installation is starting.</div>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="settings-section card settings-install-card">
      <div class="settings-row">
        <div>
          <div>Install Questify</div>
          <div class="text-muted">${manualInstall
            ? manualInstall.description
            : "Add the app to this device for quick access."}</div>
        </div>
        <button id="install-app-btn" class="btn btn-sm" type="button">Install app</button>
      </div>
      ${isConfirmingAppInstall ? `
        <dialog class="settings-install-dialog" id="install-app-dialog" aria-labelledby="install-app-confirm-title" aria-describedby="install-app-confirm-copy">
          <div class="settings-install-dialog__brand">
            <img src="logo.svg" alt="" width="42" height="42">
            <span class="dashboard-section__eyebrow">QUESTIFY FOR THIS DEVICE</span>
          </div>
          <h2 id="install-app-confirm-title">Install Questify?</h2>
          <p id="install-app-confirm-copy">${hasNativeInstallPrompt
            ? "Continue to open your browser's installation prompt."
            : manualInstall.description}</p>
          ${manualInstall ? `
            <ol class="settings-install-dialog__steps">
              ${manualInstall.steps.map((step) => `<li>${escapeHTML(step)}</li>`).join("")}
            </ol>
          ` : ""}
          <div class="settings-install-dialog__actions">
            <button type="button" class="btn-secondary" id="cancel-install-app-btn" autofocus>Not now</button>
            <button type="button" class="btn" id="confirm-install-app-btn">${hasNativeInstallPrompt ? "Continue" : "Done"}</button>
          </div>
        </dialog>
      ` : ""}
    </div>
  `;
}

// -------------------------------------
// Performance: debounce utility
// Store debounced functions at module level to prevent memory leaks
// -------------------------------------
const debouncedFunctions = new Map();

function debounce(fn, delay) {
  // Create a unique key for this function/delay combination
  // In practice, we reuse the same debounced function for the same purpose
  let timeoutId;
  return function debounced(...args) {
    clearTimeout(timeoutId);
    timeoutId = setTimeout(() => fn.apply(this, args), delay);
  };
}

// -------------------------------------
// Security: HTML escaping
// -------------------------------------
// Converts special HTML characters to their safe text equivalents.
// MUST be used any time user-typed text (name, challenge title, search
// query) is inserted into an HTML template string - otherwise a user
// could type something like <img src=x onerror=...> and have it
// execute as real HTML instead of displaying as plain text.
function escapeHTML(str) {
  const div = document.createElement("div");
  div.textContent = String(str ?? "");
  return div.innerHTML;
}

function escapeAttribute(str) {
  return escapeHTML(str).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// -------------------------------------
// Validation: reusable utility
// -------------------------------------
const VALIDATION_RULES = {
  challengeTitle: { minLength: 1, maxLength: 50 },
  userName: { minLength: 1, maxLength: 30 },
};

function normalizeText(value) {
  return value.replace(/\s+/g, " ").trim();
}

function validateText(rawValue, options) {
  const { minLength = 1, maxLength = 100, fieldName = "This field" } = options;
  const value = normalizeText(rawValue || "");

  if (value.length < minLength) {
    return { isValid: false, errorMessage: `${fieldName} cannot be empty.`, value };
  }

  if (value.length > maxLength) {
    return {
      isValid: false,
      errorMessage: `${fieldName} must be ${maxLength} characters or fewer.`,
      value,
    };
  }

  return { isValid: true, errorMessage: "", value };
}

// -------------------------------------
// Character counter UI helper
// -------------------------------------
function updateCharCounter(inputEl, counterEl, maxLength) {
  const length = inputEl.value.length;
  counterEl.textContent = `${length}/${maxLength}`;
  counterEl.classList.toggle("is-near-limit", length > maxLength * 0.8 && length <= maxLength);
  counterEl.classList.toggle("is-at-limit", length > maxLength);
}

// -------------------------------------
// Challenge difficulty config
// -------------------------------------
const DIFFICULTY_CONFIG = {
  easy: { label: "Easy", xpValue: 10 },
  medium: { label: "Medium", xpValue: 15 },
  hard: { label: "Hard", xpValue: 20 },
};

function getDifficultyConfig(difficulty) {
  return DIFFICULTY_CONFIG[difficulty] || DIFFICULTY_CONFIG.easy;
}

function getChallengeXpValue(challenge) {
  const storedXpValue = Number.isFinite(Number(challenge.xpValue)) ? Number(challenge.xpValue) : 0;
  if (challenge.isLockIn || challenge.completed || challenge.archived) return storedXpValue;
  return getDifficultyConfig(challenge.difficulty).xpValue;
}

// -------------------------------------
// Challenge category config
// -------------------------------------
const CATEGORY_CONFIG = {
  general: { label: "General", icon: "note" },
  health: { label: "Health", icon: "check" },
  work: { label: "Work", icon: "target" },
  learning: { label: "Learning", icon: "calendar" },
  personal: { label: "Personal", icon: "award" },
  lockin: { label: "Lock In", icon: "lock" },
};

const HABIT_CATEGORY_IDS = ["general", "health", "work", "learning", "personal"];
const APP_ICON_IDS = new Set([
  "note", "check", "target", "calendar", "award", "lock", "home", "user",
  "settings", "bell", "more", "clock", "repeat", "book", "alert", "camera",
]);

function renderAppIcon(name, className = "questify-icon") {
  const icon = APP_ICON_IDS.has(name) ? name : "note";
  return `<svg class="${className}" aria-hidden="true" focusable="false"><use href="#icon-${icon}"></use></svg>`;
}

function formatHabitTitleForDisplay(title) {
  return String(title || "")
    .replace(/[\u{1F1E6}-\u{1F1FF}\u{1F300}-\u{1FAFF}\u{2300}-\u{23FF}\u{2600}-\u{27BF}\uFE0F\u200D]/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function renderNotificationIcon(icon) {
  const legacyIcons = { "⏰": "clock", "🎉": "award", "🏆": "award", "🔔": "bell" };
  return renderAppIcon(APP_ICON_IDS.has(icon) ? icon : legacyIcons[icon] || "note", "notif-item__icon-svg");
}

function renderBadgeIcon(badge) {
  const tier = ["easy", "medium", "hard"].includes(badge?.tier) ? badge.tier : "easy";
  const emoji = typeof badge?.icon === "string" && badge.icon.trim() ? badge.icon : "🏅";
  return `<span class="badge-card__emoji badge-card__emoji--${tier}" aria-hidden="true">${escapeHTML(emoji)}</span>`;
}

function getCategoryConfig(category) {
  return CATEGORY_CONFIG[category] || CATEGORY_CONFIG.general;
}

function getHabitCategoryId(category) {
  return HABIT_CATEGORY_IDS.includes(category) ? category : "general";
}

function renderHabitCategoryTag(category) {
  const categoryId = getHabitCategoryId(category);
  const config = getCategoryConfig(categoryId);
  return `<span class="category-tag habit-category-tag">${renderAppIcon(config.icon)} ${escapeHTML(config.label)}</span>`;
}

// -------------------------------------
// Challenge recurrence config
// -------------------------------------
const RECURRENCE_CONFIG = {
  none: { label: "One-time" },
  daily: { label: "Daily", offsetDays: 1 },
  weekly: { label: "Weekly", offsetDays: 7 },
};

function getRecurrenceConfig(recurrence) {
  return RECURRENCE_CONFIG[recurrence] || RECURRENCE_CONFIG.none;
}

// -------------------------------------
// Challenges: scheduled date helpers
// -------------------------------------

// Old challenges created before this feature won't have a scheduledDate,
// so we fall back to their creation date - same migration-safety pattern
// used throughout (Module 6, Module 13).
function getChallengeScheduledDate(challenge) {
  const dateStr = challenge.scheduledDate || 
    (challenge.dateCreated ? challenge.dateCreated.slice(0, 10) : getTodayDateString());
  
  return isValidDateString(dateStr) ? dateStr : getTodayDateString();
}

function isValidDateString(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || "")) return false;
  const [year, month, day] = dateStr.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

// -------------------------------------
// Challenges: shared derived-data helpers
// -------------------------------------
function getCompletedChallenges(s = state) {
  return s.challenges.filter((c) => c.completed);
}

function getCompletionCountByDifficulty(s = state) {
  const counts = { easy: 0, medium: 0, hard: 0 };
  getCompletedChallenges(s).forEach((c) => {
    const d = c.difficulty || "easy";
    counts[d] = (counts[d] || 0) + 1;
  });
  return counts;
}

// -------------------------------------
// Badge helpers: aggregations for the new feature-specific badges
// -------------------------------------
function getCompletedLockIns(s = state) {
  return s.challenges.filter((c) => c.completed && c.isLockIn);
}

function getTotalLockInMinutes(s = state) {
  return getCompletedLockIns(s).reduce((sum, c) => sum + (c.actualMinutes || 0), 0);
}

function getMaxLockInOvertimeMinutes(s = state) {
  const overtimes = getCompletedLockIns(s).map((c) => (c.actualMinutes || 0) - (c.targetMinutes || 0));
  return overtimes.length ? Math.max(...overtimes) : 0;
}

// Highest number of completed occurrences of any single recurring
// challenge (grouped by title, case-insensitive) - each finished
// occurrence spawns the next one, so this tracks how long a habit chain
// has been kept up.
function getMaxRecurringCompletionStreak(s = state) {
  const counts = {};
  s.challenges
    .filter((c) => c.completed && c.recurrence && c.recurrence !== "none")
    .forEach((c) => {
      const key = c.title.trim().toLowerCase();
      counts[key] = (counts[key] || 0) + 1;
    });
  const values = Object.values(counts);
  return values.length ? Math.max(...values) : 0;
}

function hasCompletedAnOverdueChallenge(s = state) {
  return s.challenges.some((c) => {
    if (!c.completed || !c.dateCompleted) return false;
    return c.dateCompleted.slice(0, 10) > getChallengeScheduledDate(c);
  });
}

function getCategoryCompletionCounts(s = state) {
  const counts = {};
  getCompletedChallenges(s).forEach((c) => {
    const cat = c.category || "general";
    counts[cat] = (counts[cat] || 0) + 1;
  });
  return counts;
}

function getHabitCompletionCountsByDifficulty(s = state) {
  const counts = { easy: 0, medium: 0, hard: 0 };
  (s.habits || []).forEach((habit) => {
    const hasDifficulty = Object.prototype.hasOwnProperty.call(
      CONFIG.HABIT_XP_REWARDS,
      habit.difficulty
    );
    const difficulty = hasDifficulty ? habit.difficulty : "medium";
    counts[difficulty] += Array.isArray(habit.completedDates) ? habit.completedDates.length : 0;
  });
  return counts;
}

function getHabitCategoryCompletionCounts(s = state) {
  const counts = {};
  (s.habits || []).forEach((habit) => {
    const category = getHabitCategoryId(habit.category);
    counts[category] = (counts[category] || 0) +
      (Array.isArray(habit.completedDates) ? habit.completedDates.length : 0);
  });
  return counts;
}

// -------------------------------------
// Challenges: state functions
// -------------------------------------
function generateId() {
  if (typeof window.crypto?.randomUUID === "function") return window.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function addChallenge(
  title,
  difficulty = "easy",
  scheduledDate = "",
  category = "general",
  recurrence = "none"
) {
  const result = validateText(title, {
    ...VALIDATION_RULES.challengeTitle,
    fieldName: "Challenge title",
  });

  if (!result.isValid) {
    console.warn("addChallenge blocked by validation:", result.errorMessage);
    return false;
  }

  const config = getDifficultyConfig(difficulty);
  const finalScheduledDate = scheduledDate || getTodayDateString();

  const newChallenge = {
    id: generateId(),
    recurrenceSeriesId: RECURRENCE_CONFIG[recurrence]?.offsetDays ? generateId() : null,
    title: result.value,
    difficulty: DIFFICULTY_CONFIG[difficulty] ? difficulty : "easy",
    xpValue: config.xpValue,
    category: CATEGORY_CONFIG[category] ? category : "general",
    recurrence: RECURRENCE_CONFIG[recurrence] ? recurrence : "none",
    scheduledDate: finalScheduledDate,
    completed: false,
    archived: false,
    dateCreated: new Date().toISOString(),
  };
  state.challenges.push(newChallenge);
  state.user.hasSeenFirstStepWelcome = true;
  saveState();
  return true;
}

// Creates the next occurrence of a recurring challenge once its current
// instance is completed, scheduled `offsetDays` after the instance that
// was just finished. Keeps the same title/difficulty/category/recurrence
// so the series continues indefinitely until the user deletes/archives it.
function spawnNextRecurrence(sourceChallenge) {
  const recurrenceConfig = getRecurrenceConfig(sourceChallenge.recurrence);
  if (!recurrenceConfig.offsetDays) return;

  const nextDate = getDateStringWithOffset(recurrenceConfig.offsetDays);

  const nextChallenge = {
    id: generateId(),
    recurrenceSeriesId: sourceChallenge.recurrenceSeriesId || null,
    title: sourceChallenge.title,
    difficulty: sourceChallenge.difficulty,
    xpValue: sourceChallenge.isLockIn
      ? sourceChallenge.xpValue
      : getDifficultyConfig(sourceChallenge.difficulty).xpValue,
    category: sourceChallenge.category || "general",
    recurrence: sourceChallenge.recurrence,
    scheduledDate: nextDate,
    completed: false,
    archived: false,
    dateCreated: new Date().toISOString(),
  };
  state.challenges.push(nextChallenge);
}

function deleteChallenge(id) {
  state.challenges = state.challenges.filter((c) => c.id !== id);
  saveState();
}

function updateChallenge(id, updates, scope = "single") {
  const challenge = state.challenges.find((item) => item.id === id && !item.isLockIn);
  if (!challenge || challenge.completed || challenge.archived) {
    return { ok: false, error: "This challenge can no longer be edited." };
  }

  const titleResult = validateText(updates.title, {
    ...VALIDATION_RULES.challengeTitle,
    fieldName: "Challenge title",
  });
  if (!titleResult.isValid) return { ok: false, error: titleResult.errorMessage };
  if (!DIFFICULTY_CONFIG[updates.difficulty]) {
    return { ok: false, error: "Choose a valid difficulty." };
  }
  if (!CATEGORY_CONFIG[updates.category] || updates.category === "lockin") {
    return { ok: false, error: "Choose a valid category." };
  }
  if (!RECURRENCE_CONFIG[updates.recurrence]) {
    return { ok: false, error: "Choose a valid repeat schedule." };
  }
  if (!isValidDateString(updates.scheduledDate)) {
    return { ok: false, error: "Choose a valid due date." };
  }

  const originalDate = getChallengeScheduledDate(challenge);
  const seriesId = updates.recurrence === "none"
    ? null
    : challenge.recurrenceSeriesId || generateId();
  const targets = scope === "series" && challenge.recurrenceSeriesId
    ? state.challenges.filter((item) =>
        item.recurrenceSeriesId === challenge.recurrenceSeriesId &&
        !item.completed &&
        getChallengeScheduledDate(item) >= originalDate
      )
    : [challenge];

  targets.forEach((item) => {
    item.title = titleResult.value;
    item.difficulty = updates.difficulty;
    item.xpValue = getDifficultyConfig(updates.difficulty).xpValue;
    item.category = updates.category;
    item.recurrence = updates.recurrence;
    item.recurrenceSeriesId = seriesId;
    if (item.id === id) item.scheduledDate = updates.scheduledDate;
  });

  saveState();
  return { ok: true, updatedCount: targets.length };
}

function deleteChallengeSeries(id) {
  const challenge = state.challenges.find((item) => item.id === id);
  if (!challenge || !challenge.recurrence || challenge.recurrence === "none") return false;
  const seriesId = challenge.recurrenceSeriesId;
  state.challenges = state.challenges.filter((item) => {
    if (item.isLockIn || item.recurrence !== challenge.recurrence) return true;
    if (seriesId) return item.recurrenceSeriesId !== seriesId;
    if (item.recurrenceSeriesId) return true;
    return item.title !== challenge.title ||
      item.difficulty !== challenge.difficulty ||
      (item.category || "general") !== (challenge.category || "general");
  });
  saveState();
  return true;
}

function addHabit(title, description = "", difficulty = "medium", category = "general", templateId = null) {
  const result = validateText(title, {
    ...VALIDATION_RULES.challengeTitle,
    fieldName: "Habit name",
  });
  if (!result.isValid) return { ok: false, error: result.errorMessage };
  const cleanDescription = typeof description === "string" ? description.trim() : "";
  if (cleanDescription.length > 180) {
    return { ok: false, error: "Habit descriptions must be 180 characters or fewer." };
  }

  state.habits.push({
    id: generateId(),
    title: result.value,
    createdAt: new Date().toISOString(),
    createdDate: getTodayDateString(),
    description: cleanDescription,
    difficulty: CONFIG.HABIT_XP_REWARDS[difficulty] ? difficulty : "medium",
    category: getHabitCategoryId(category),
    completedDates: [],
    xpAwardedDates: [],
    archived: false,
    templateIds: templateId ? [templateId] : [],
  });
  saveState();
  return { ok: true };
}

function editHabit(id, title, description, difficulty, category) {
  const habit = state.habits.find((item) => item.id === id);
  if (!habit) return { ok: false, error: "This habit could not be found." };
  const result = validateText(title, {
    ...VALIDATION_RULES.challengeTitle,
    fieldName: "Habit name",
  });
  if (!result.isValid) return { ok: false, error: result.errorMessage };
  const cleanDescription = typeof description === "string" ? description.trim() : "";
  if (cleanDescription.length > 180) {
    return { ok: false, error: "Habit descriptions must be 180 characters or fewer." };
  }

  habit.title = result.value;
  habit.description = cleanDescription;
  if (CONFIG.HABIT_XP_REWARDS[difficulty]) habit.difficulty = difficulty;
  habit.category = getHabitCategoryId(category);
  saveState();
  return { ok: true };
}

function deleteHabit(id) {
  const index = state.habits.findIndex((habit) => habit.id === id);
  if (index < 0) return false;
  state.habits.splice(index, 1);
  saveState();
  return true;
}

function getHabitCheckInCount(habit) {
  return Array.isArray(habit?.completedDates) ? habit.completedDates.length : 0;
}

function getHabitXpForDate(dateStr, s = state) {
  return (s.habitXpLedger || [])
    .filter((entry) => entry.date === dateStr)
    .reduce((total, entry) => total + entry.amount, 0);
}

function toggleHabitCompletion(id, dateStr = getTodayDateString()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || dateStr > getTodayDateString()) {
    return false;
  }
  const habit = state.habits.find((item) => item.id === id && !item.archived);
  if (!habit) return false;
  if (dateStr < getTodayDateString() && !state.preferences.allowPastHabitEdits) {
    showToast(
      "Turn on Edit past habits to record a check-in for an earlier date, even before this habit was added.",
      "info",
      {
        label: "Go to Settings",
        onClick: openPastHabitSettings,
      }
    );
    return false;
  }
  const createdDate = habit.createdDate || (habit.createdAt || "").slice(0, 10);
  if (createdDate && dateStr < createdDate &&
      !(dateStr < getTodayDateString() && state.preferences.allowPastHabitEdits)) {
    showToast("This habit did not exist on that date.", "info");
    return false;
  }

  habit.completedDates = Array.isArray(habit.completedDates) ? habit.completedDates : [];
  habit.completedDatesRecordedAt = habit.completedDatesRecordedAt &&
    typeof habit.completedDatesRecordedAt === "object"
    ? habit.completedDatesRecordedAt
    : {};
  habit.completedDatesRecordedOn = habit.completedDatesRecordedOn &&
    typeof habit.completedDatesRecordedOn === "object"
    ? habit.completedDatesRecordedOn
    : {};
  habit.xpAwardedDates = Array.isArray(habit.xpAwardedDates) ? habit.xpAwardedDates : [];
  let xpAwarded = 0;

  const completionIndex = habit.completedDates.indexOf(dateStr);
  if (completionIndex >= 0) {
    habit.completedDates.splice(completionIndex, 1);
    delete habit.completedDatesRecordedAt[dateStr];
    delete habit.completedDatesRecordedOn[dateStr];
    saveState();
    return true;
  }

  habit.completedDates.push(dateStr);
  habit.completedDatesRecordedAt[dateStr] = new Date().toISOString();
  habit.completedDatesRecordedOn[dateStr] = getTodayDateString();
  if (!habit.xpAwardedDates.includes(dateStr)) {
    habit.xpAwardedDates.push(dateStr);
    const reward = CONFIG.HABIT_XP_REWARDS[habit.difficulty] || CONFIG.HABIT_XP_REWARDS.medium;
    state.habitXpLedger = Array.isArray(state.habitXpLedger) ? state.habitXpLedger : [];
    if (!state.habitXpLedger.some((entry) => entry.id === `${habit.id}:${dateStr}`)) {
      state.habitXpLedger.push({
        id: `${habit.id}:${dateStr}`,
        habitId: habit.id,
        habitTitle: habit.title,
        date: dateStr,
        amount: reward,
      });
      awardXp(reward, { skipSave: true });
      xpAwarded = reward;
    }
  }
  if (dateStr === getTodayDateString()) updateStreak();
  checkBadges({ skipSave: true });
  saveState();
  const activeHabits = getActiveHabits();
  const routineComplete = dateStr === getTodayDateString() &&
    activeHabits.length > 0 &&
    activeHabits.every((item) => item.completedDates.includes(dateStr));
  const xpMessage = xpAwarded ? ` · +${xpAwarded} XP` : "";
  showToast(
    routineComplete
      ? `Daily routine complete! All ${activeHabits.length} habits checked in${xpMessage}.`
      : `Habit checked in: ${habit.title}${xpMessage}.`,
    "success"
  );
  triggerCompletionFeedback();
  return true;
}

function archiveHabit(id) {
  const habit = state.habits.find((item) => item.id === id);
  if (!habit) return;
  habit.archived = !habit.archived;
  saveState();
}

function getActiveHabits(s = state) {
  return (s.habits || []).filter((habit) => !habit.archived);
}

function reorderHabits(sourceId, targetId, placement = "before") {
  const active = getActiveHabits();
  const sourceIndex = active.findIndex((habit) => habit.id === sourceId);
  const targetIndex = active.findIndex((habit) => habit.id === targetId);
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return false;
  const [moved] = active.splice(sourceIndex, 1);
  const remainingTargetIndex = active.findIndex((habit) => habit.id === targetId);
  active.splice(remainingTargetIndex + (placement === "after" ? 1 : 0), 0, moved);
  let activeIndex = 0;
  state.habits = state.habits.map((habit) =>
    habit.archived ? habit : active[activeIndex++]
  );
  saveState();
  return true;
}

function getHabitCompletionsForDate(dateStr, s = state, includeArchived = false) {
  const habits = includeArchived ? (s.habits || []) : getActiveHabits(s);
  return habits.filter(
    (habit) => Array.isArray(habit.completedDates) && habit.completedDates.includes(dateStr)
  );
}

function getHabitCompletionDates(s = state) {
  return [...new Set(
    (s.habits || []).flatMap((habit) =>
      (Array.isArray(habit.completedDates) ? habit.completedDates : [])
        .filter((date) => isHabitCompletionOnRecordedDate(habit, date))
    )
  )].sort();
}

function isHabitCompletionOnRecordedDate(habit, dateStr) {
  const recordedOn = habit.completedDatesRecordedOn?.[dateStr];
  if (typeof recordedOn === "string" && isValidDateString(recordedOn)) {
    return recordedOn === dateStr;
  }
  const recordedAt = habit.completedDatesRecordedAt?.[dateStr];
  if (!recordedAt) return true;
  const recordedDate = new Date(recordedAt);
  return Number.isFinite(recordedDate.getTime()) &&
    formatLocalDateString(recordedDate) === dateStr;
}

function getLongestHabitStreak(s = state) {
  let longest = 0;
  let current = 0;
  let previousDate = null;
  getHabitCompletionDates(s).forEach((dateStr) => {
    current = previousDate && getDaysBetween(previousDate, dateStr) === 1 ? current + 1 : 1;
    longest = Math.max(longest, current);
    previousDate = dateStr;
  });
  return longest;
}

function getOverallHabitStreakStats(s = state, today = getTodayDateString()) {
  const dates = new Set(getHabitCompletionDates(s));
  let current = 0;
  let cursor = dates.has(today) ? today : addDaysToDateString(today, -1);
  while (dates.has(cursor)) {
    current += 1;
    cursor = addDaysToDateString(cursor, -1);
  }
  return { current, longest: getLongestHabitStreak(s) };
}

function getTotalHabitCompletions(s = state) {
  return (s.habits || []).reduce(
    (total, habit) => total + (Array.isArray(habit.completedDates) ? habit.completedDates.length : 0),
    0
  );
}

function getTotalWins(s = state) {
  return getCompletedChallenges(s).length + getTotalHabitCompletions(s);
}

function shouldShowFirstRunGuidance(s = state) {
  return !s.user.hasSeenTour &&
    !s.user.hasCompletedTour &&
    !s.user.hasSeenFirstStepWelcome &&
    !(s.challenges || []).length &&
    !(s.habits || []).length &&
    !(s.notes || []).length &&
    getTotalWins(s) === 0;
}

function addDaysToDateString(dateStr, offset) {
  const date = new Date(`${dateStr}T00:00:00`);
  date.setDate(date.getDate() + offset);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function getHabitStreakStats(habit, today = getTodayDateString()) {
  const dates = new Set(
    (Array.isArray(habit.completedDates) ? habit.completedDates : [])
      .filter((date) => isHabitCompletionOnRecordedDate(habit, date))
  );
  let longest = 0;
  let streak = 0;
  let previous = null;
  [...dates].sort().forEach((date) => {
    streak = previous && getDaysBetween(previous, date) === 1 ? streak + 1 : 1;
    longest = Math.max(longest, streak);
    previous = date;
  });

  let current = 0;
  let cursor = dates.has(today) ? today : addDaysToDateString(today, -1);
  while (dates.has(cursor)) {
    current += 1;
    cursor = addDaysToDateString(cursor, -1);
  }
  return { current, longest };
}

function getHabitCompletionRate(habits, startDate, endDate) {
  return getFixedHabitPeriodCompletionRate(habits, startDate, endDate);
}

function getFixedHabitPeriodCompletionRate(habits, startDate, endDate) {
  if (endDate < startDate) return { expected: 0, completed: 0, percent: 0 };
  const days = getDaysBetween(startDate, endDate) + 1;
  const expected = days * habits.length;
  let completed = 0;
  habits.forEach((habit) => {
    const completedDates = new Set(Array.isArray(habit.completedDates) ? habit.completedDates : []);
    completed += [...completedDates].filter((date) => date >= startDate && date <= endDate).length;
  });

  return { expected, completed, percent: getPrecisePercentage(completed, expected) };
}

function getPrecisePercentage(numerator, denominator) {
  const total = Number.isFinite(denominator) ? Math.max(0, Math.floor(denominator)) : 0;
  if (!total) return 0;
  const count = Number.isFinite(numerator)
    ? Math.max(0, Math.min(total, Math.floor(numerator)))
    : 0;
  if (count === total) return 100;
  return Math.floor((count * 10000) / total) / 100;
}

function getRelativeCompletionChange(current, previous) {
  const currentRate = current.expected > 0 ? current.completed / current.expected : 0;
  const previousRate = previous.expected > 0 ? previous.completed / previous.expected : 0;
  if (previousRate === 0) return currentRate === 0 ? 0 : null;
  return ((currentRate - previousRate) / previousRate) * 100;
}

function formatPercentage(percent) {
  return Number.isInteger(percent)
    ? String(percent)
    : percent.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function getHabitFirstEligibleDate(habit, periodStartDate) {
  if (state.preferences.allowPastHabitEdits) return periodStartDate;
  const createdDate = habit.createdDate || (habit.createdAt || "").slice(0, 10);
  return createdDate > periodStartDate ? createdDate : periodStartDate;
}

function isHabitEligibleOnDate(habit, dateStr) {
  const createdDate = habit.createdDate || (habit.createdAt || "").slice(0, 10);
  return !createdDate || createdDate <= dateStr ||
    (state.preferences.allowPastHabitEdits && dateStr < getTodayDateString());
}

function getWeekStartDay() {
  return state.preferences.weekStart === "monday" ? 1 : 0;
}

function getWeekOffset(date) {
  return (date.getDay() - getWeekStartDay() + 7) % 7;
}

function getConfiguredWeekDates(referenceDate = getTodayDateString()) {
  const referenceDateString = referenceDate instanceof Date
    ? formatLocalDateString(referenceDate)
    : referenceDate;
  const referenceDateObject = new Date(`${referenceDateString}T00:00:00`);
  const weekStart = addDaysToDateString(
    referenceDateString,
    -getWeekOffset(referenceDateObject)
  );
  return Array.from({ length: 7 }, (_, index) =>
    addDaysToDateString(weekStart, index)
  );
}

function getTotalDaysInActivityPeriod(periodType, targetDate) {
  if (periodType === "week") return 7;

  const date = targetDate instanceof Date
    ? new Date(targetDate.getTime())
    : new Date(`${targetDate}T00:00:00`);
  if (!Number.isFinite(date.getTime())) {
    throw new TypeError("A valid target date is required for month and year activity periods.");
  }

  if (periodType === "month") {
    return new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  }
  if (periodType === "year") {
    const year = date.getFullYear();
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 366 : 365;
  }
  throw new RangeError(`Unsupported activity period: ${periodType}`);
}

function getActiveHabitDayCount(habits, startDate, endDate) {
  const activeDates = new Set();
  habits.forEach((habit) => {
    (Array.isArray(habit.completedDates) ? habit.completedDates : []).forEach((date) => {
      if (typeof date === "string" && date >= startDate && date <= endDate &&
          isHabitEligibleOnDate(habit, date)) activeDates.add(date);
    });
  });
  return activeDates.size;
}

function getHabitAnalytics(period = "week", referenceDate = new Date(`${getTodayDateString()}T00:00:00`)) {
  const today = getTodayDateString();
  const activeHabits = getActiveHabits();
  const selectedDate = formatLocalDateString(referenceDate);
  const selectedDateObject = new Date(`${selectedDate}T00:00:00`);
  const selectedYear = selectedDateObject.getFullYear();
  const selectedMonth = selectedDateObject.getMonth();
  let startDate = selectedDate;
  let endDate = selectedDate;

  if (period === "week") {
    startDate = addDaysToDateString(selectedDate, -getWeekOffset(selectedDateObject));
    endDate = addDaysToDateString(startDate, 6);
  } else if (period === "month") {
    startDate = `${selectedDate.slice(0, 8)}01`;
    endDate = `${selectedDate.slice(0, 7)}-${String(new Date(selectedYear, selectedMonth + 1, 0).getDate()).padStart(2, "0")}`;
  } else if (period === "year") {
    startDate = `${selectedYear}-01-01`;
    endDate = `${selectedYear}-12-31`;
  }

  const rate = getFixedHabitPeriodCompletionRate(activeHabits, startDate, endDate);
  const percent = rate.percent;
  const completedHabits = activeHabits.filter((habit) =>
    (habit.completedDates || []).some((date) => date >= startDate && date <= endDate)
  );
  const missedHabits = activeHabits.filter((habit) => {
    for (let cursor = startDate; cursor <= endDate; cursor = addDaysToDateString(cursor, 1)) {
      if (!(habit.completedDates || []).includes(cursor)) return true;
    }
    return false;
  });
  const consistency = activeHabits.map((habit) => {
    const habitRate = getFixedHabitPeriodCompletionRate([habit], startDate, endDate);
    return { habit, ...habitRate, ...getHabitStreakStats(habit, today) };
  }).sort((a, b) => b.percent - a.percent || b.current - a.current);

  const pointCount = period === "day"
    ? 1
    : period === "week"
    ? 7
    : period === "month"
    ? new Date(selectedYear, selectedMonth + 1, 0).getDate()
    : 0;
  const pointsStartDate = startDate;
  const dailyPoints = Array.from({ length: pointCount }, (_, index) => {
    const date = period === "day"
      ? selectedDate
      : addDaysToDateString(pointsStartDate, index);
    const dayRate = getFixedHabitPeriodCompletionRate(activeHabits, date, date);
    const dayDate = new Date(`${date}T00:00:00`);
    return {
      date,
      dayNumber: dayDate.getDate(),
      weekday: CALENDAR_WEEKDAY_LABELS[dayDate.getDay()],
      label: period === "day"
        ? new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" }).format(dayDate)
        : period === "week"
        ? `${CALENDAR_WEEKDAY_LABELS[dayDate.getDay()]} ${dayDate.getDate()}`
        : String(dayDate.getDate()),
      fullLabel: new Intl.DateTimeFormat(undefined, {
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
      }).format(dayDate),
      percent: dayRate.percent,
      completed: dayRate.completed,
      expected: dayRate.expected,
      isFuture: date > today,
    };
  });
  const yearlyMonths = period === "year"
    ? Array.from({ length: 12 }, (_, monthIndex) => {
        const monthStartDate = new Date(selectedYear, monthIndex, 1);
        const monthStart = `${selectedYear}-${String(monthIndex + 1).padStart(2, "0")}-01`;
        const monthEnd = `${selectedYear}-${String(monthIndex + 1).padStart(2, "0")}-${String(new Date(selectedYear, monthIndex + 1, 0).getDate()).padStart(2, "0")}`;
        const isFuture = monthStart > today;
        const monthRate = getFixedHabitPeriodCompletionRate(activeHabits, monthStart, monthEnd);
        return {
          label: new Intl.DateTimeFormat(undefined, { month: "long" }).format(monthStartDate),
          shortLabel: new Intl.DateTimeFormat(undefined, { month: "short" }).format(monthStartDate),
          dateKey: monthStart.slice(0, 7),
          completed: monthRate.completed,
          expected: monthRate.expected,
          percent: monthRate.percent,
          isCurrent: monthStart.slice(0, 7) === selectedDate.slice(0, 7),
          isFuture,
        };
      })
    : [];

  const selectedDayHabits = activeHabits;
  const selectedDayCompleted = selectedDayHabits.filter((habit) =>
    (habit.completedDates || []).includes(selectedDate)
  );
  const selectedMonthEnd = `${selectedDate.slice(0, 7)}-${String(new Date(selectedYear, selectedMonth + 1, 0).getDate()).padStart(2, "0")}`;
  const selectedMonthStart = `${selectedDate.slice(0, 7)}-01`;
  const selectedMonthRate = getFixedHabitPeriodCompletionRate(activeHabits, selectedMonthStart, selectedMonthEnd);
  const previousMonthDate = new Date(selectedYear, selectedMonth - 1, 1);
  const previousMonthStart = `${previousMonthDate.getFullYear()}-${String(previousMonthDate.getMonth() + 1).padStart(2, "0")}-01`;
  const previousMonthEnd = `${previousMonthStart.slice(0, 7)}-${String(new Date(previousMonthDate.getFullYear(), previousMonthDate.getMonth() + 1, 0).getDate()).padStart(2, "0")}`;
  const previousMonthRate = getFixedHabitPeriodCompletionRate(activeHabits, previousMonthStart, previousMonthEnd);
  const overallStreak = getOverallHabitStreakStats(state, today);
  let bestPerformingDay = null;
  if (period === "month") {
    const weekdayTotals = Array.from({ length: 7 }, (_, weekday) => {
      let completed = 0;
      let expected = 0;
      for (let cursor = startDate; cursor <= endDate; cursor = addDaysToDateString(cursor, 1)) {
        if (new Date(`${cursor}T00:00:00`).getDay() !== weekday) continue;
        const dayRate = getFixedHabitPeriodCompletionRate(activeHabits, cursor, cursor);
        completed += dayRate.completed;
        expected += dayRate.expected;
      }
      return { weekday, percent: expected ? getPrecisePercentage(completed, expected) : -1 };
    }).filter((item) => item.percent >= 0);
    if (weekdayTotals.length) {
      const best = weekdayTotals.sort((a, b) => b.percent - a.percent)[0];
      bestPerformingDay = { label: CALENDAR_WEEKDAY_LABELS[best.weekday], percent: best.percent };
    }
  }

  return {
    period,
    startDate,
    endDate,
    percent,
    completed: rate.completed,
    expected: rate.expected,
    hasData: true,
    activeCount: activeHabits.length,
    totalCount: (state.habits || []).length,
    completedHabitCount: completedHabits.length,
    todayCompleted: selectedDayCompleted.length,
    todayRemaining: Math.max(0, selectedDayHabits.length - selectedDayCompleted.length),
    selectedDayHabitCount: selectedDayHabits.length,
    currentStreak: overallStreak.current,
    bestStreak: overallStreak.longest,
    dailyPoints,
    yearlyMonths,
    consistentHabits: consistency.slice(0, 3),
    missedHabits,
    monthlyChange: getRelativeCompletionChange(selectedMonthRate, previousMonthRate),
    bestPerformingDay,
  };
}

function getMonthBounds(monthKey) {
  if (!/^\d{4}-\d{2}$/.test(monthKey)) {
    throw new RangeError(`Unsupported summary month: ${monthKey}`);
  }
  const [year, month] = monthKey.split("-").map(Number);
  const lastDay = new Date(year, month, 0).getDate();
  return {
    startDate: `${monthKey}-01`,
    endDate: `${monthKey}-${String(lastDay).padStart(2, "0")}`,
  };
}

function createMonthlySummary(monthKey) {
  const { startDate, endDate } = getMonthBounds(monthKey);
  const habits = (state.habits || []).map((habit) => {
    const completedDates = new Set(
      Array.isArray(habit.completedDates) ? habit.completedDates : []
    );
    let expected = 0;
    let completed = 0;
    for (let date = startDate; date <= endDate; date = addDaysToDateString(date, 1)) {
      if (!isHabitEligibleOnDate(habit, date)) continue;
      expected += 1;
      if (completedDates.has(date)) completed += 1;
    }
    return {
      habitId: habit.id,
      title: formatHabitTitleForDisplay(habit.title),
      completed,
      expected,
      percent: getPrecisePercentage(completed, expected),
    };
  }).filter((habit) => habit.expected > 0)
    .sort((a, b) => b.percent - a.percent || b.completed - a.completed);
  const completions = habits.reduce((total, habit) => total + habit.completed, 0);
  const expected = habits.reduce((total, habit) => total + habit.expected, 0);
  const monthChallenges = (state.challenges || []).filter((challenge) => {
    if (!challenge.completed) return false;
    const completedDate = typeof challenge.dateCompleted === "string"
      ? challenge.dateCompleted.slice(0, 10)
      : "";
    return completedDate >= startDate && completedDate <= endDate;
  });
  const regularChallenges = monthChallenges.filter((challenge) => !challenge.isLockIn).length;
  const lockIns = monthChallenges.length - regularChallenges;

  return {
    id: monthKey,
    startDate,
    endDate,
    generatedAt: new Date().toISOString(),
    habitCheckins: completions,
    expectedHabitCheckins: expected,
    habitPercent: getPrecisePercentage(completions, expected),
    challengeCount: regularChallenges,
    lockInCount: lockIns,
    totalWins: completions + monthChallenges.length,
    habits,
    notificationRecordedAt: null,
    systemNotificationSentAt: null,
  };
}

function getLatestClosedMonthKey(today = getTodayDateString()) {
  const firstOfCurrentMonth = new Date(`${today.slice(0, 7)}-01T00:00:00`);
  firstOfCurrentMonth.setDate(firstOfCurrentMonth.getDate() - 1);
  return formatLocalDateString(firstOfCurrentMonth).slice(0, 7);
}

function ensureMonthlySummaryArchive() {
  const latestClosedMonth = getLatestClosedMonthKey();
  const historyDates = (state.habits || []).flatMap((habit) => [
    habit.createdDate,
    ...(Array.isArray(habit.completedDates) ? habit.completedDates : []),
  ]).concat((state.challenges || []).flatMap((challenge) => [
    typeof challenge.dateCreated === "string" ? challenge.dateCreated.slice(0, 10) : "",
    typeof challenge.dateCompleted === "string" ? challenge.dateCompleted.slice(0, 10) : "",
  ])).filter(isValidDateString).filter((date) => date <= `${latestClosedMonth}-31`).sort();
  if (!historyDates.length) return;

  let monthKey = historyDates[0].slice(0, 7);
  const existingMonths = new Set(
    (state.monthlySummaries || []).map((summary) => summary.id)
  );
  let changed = false;
  while (monthKey <= latestClosedMonth) {
    if (!existingMonths.has(monthKey)) {
      state.monthlySummaries.push(createMonthlySummary(monthKey));
      existingMonths.add(monthKey);
      changed = true;
    }
    const nextMonth = new Date(`${monthKey}-01T00:00:00`);
    nextMonth.setMonth(nextMonth.getMonth() + 1);
    monthKey = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, "0")}`;
  }
  if (changed) {
    state.monthlySummaries.sort((a, b) => b.id.localeCompare(a.id));
    saveState();
  }

  const latestSummary = state.monthlySummaries.find((summary) => summary.id === latestClosedMonth);
  if (!latestSummary || latestSummary.notificationRecordedAt) return;
  const monthLabel = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" })
    .format(new Date(`${latestSummary.startDate}T00:00:00`));
  latestSummary.notificationRecordedAt = new Date().toISOString();
  addNotification(`Your ${monthLabel} habit summary is ready in Profile.`, "calendar", {
    allowDuringQuiet: true,
  });
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    void showSystemNotification(
      "Questify · Monthly summary",
      `Your ${monthLabel} report is ready in Profile.`,
      `questify-monthly-summary-${latestSummary.id}`,
      { url: "./#profile" }
    ).then((delivered) => {
      if (!delivered) return;
      latestSummary.systemNotificationSentAt = new Date().toISOString();
      saveState();
    });
  }
  saveState();
}

function startMonthlySummaryChecks() {
  if (monthlySummaryCheckIntervalId ||
      isFloatingPopupWindow || isStickyNoteWindow || isLockInTimerWindow ||
      isLockInFocusWindow || isSessionNoteWindow) return;
  monthlySummaryCheckIntervalId = window.setInterval(ensureMonthlySummaryArchive, 15 * 60 * 1000);
}

// -------------------------------------
// Challenges: archive system
// -------------------------------------
// Archiving hides a challenge from the normal Active/Completed lists
// without permanently deleting it (and its history/XP stay intact for
// stats and badges). Only completed challenges are meant to be archived.
function archiveChallenge(id) {
  const challenge = state.challenges.find((c) => c.id === id);
  if (!challenge) return;
  challenge.archived = true;
  saveState();
}

function unarchiveChallenge(id) {
  const challenge = state.challenges.find((c) => c.id === id);
  if (!challenge) return;
  challenge.archived = false;
  saveState();
}

// -------------------------------------
// Challenges: due-date urgency
// -------------------------------------
// Returns a comparable urgency rank for sorting: overdue challenges sort
// first (most negative = most overdue), then today, then soonest upcoming.
function getChallengeUrgencyDays(challenge) {
  return getDaysBetween(getTodayDateString(), getChallengeScheduledDate(challenge));
}

function getUrgencyStatus(challenge) {
  const days = getChallengeUrgencyDays(challenge);
  if (days < 0) return "overdue";
  if (days === 0) return "due-today";
  return "upcoming";
}

// Sorts active (incomplete) challenges by due-date urgency: overdue first
// (oldest overdue first), then due today, then soonest upcoming.
function sortByUrgency(challenges) {
  return [...challenges].sort(
    (a, b) => getChallengeUrgencyDays(a) - getChallengeUrgencyDays(b)
  );
}

function getOverdueChallenges(s = state) {
  return sortByUrgency(
    s.challenges.filter(
      (c) => !c.completed && !c.archived && !isRunningLockIn(c) && getChallengeUrgencyDays(c) < 0
    )
  );
}

function getDueTodayChallenges(s = state) {
  return s.challenges.filter(
    (c) => !c.completed && !c.archived && !isRunningLockIn(c) && getChallengeUrgencyDays(c) === 0
  );
}

// -------------------------------------
// Lock In: focused timed sessions
// -------------------------------------
// A Lock In session is a challenge with isLockIn=true and a live
// startedAt timestamp. It behaves like any other challenge once
// finished (counts for XP/streak/badges/stats) but while running it's
// surfaced through its own dedicated panel instead of the normal list,
// and it doesn't force-stop when the target time is reached - it just
// notifies and switches into an "overtime" state so the user can keep
// going or wrap up whenever they choose. Sessions can be paused (the
// clock stops accumulating) and the target time can be extended
// mid-session without losing progress.
const LOCKIN_DURATION_OPTIONS = [25, 45, 60, 90];

// XP per minute, by difficulty - mirrors the ~1:2:3.5 ratio regular
// challenges use (10/20/35 XP), scaled down to a per-minute rate.
const LOCKIN_XP_RATE = { easy: 1, medium: 1.5, hard: 2.5 };
// Minutes spent in overtime (past the original target) earn extra,
// rewarding pushing through rather than stopping right at the buzzer.
const LOCKIN_OVERTIME_MULTIPLIER = 1.5;

function isRunningLockIn(c) {
  return Boolean(c.isLockIn && c.startedAt && !c.completed);
}

function getActiveLockIn(s = state) {
  return s.challenges.find((c) => isRunningLockIn(c)) || null;
}

function formatLockInDuration(totalSeconds) {
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 1) return "<1m";
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function formatLockInClock(totalSeconds) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// Base minutes (up to the target) earn the difficulty's flat rate;
// anything beyond the original target earns that rate boosted by the
// overtime multiplier. Difficulty affects the rate, not a fixed total,
// so extending or overshooting the session always earns proportionally.
function computeLockInXp(targetMinutes, actualMinutes, difficulty) {
  const rate = LOCKIN_XP_RATE[difficulty] || LOCKIN_XP_RATE.medium;
  const baseMinutes = Math.min(actualMinutes, targetMinutes);
  const overtimeMinutes = Math.max(0, actualMinutes - targetMinutes);
  const xp = baseMinutes * rate + overtimeMinutes * rate * LOCKIN_OVERTIME_MULTIPLIER;
  return Math.max(1, Math.round(xp));
}

// Elapsed time is pause-aware: accumulatedSeconds holds everything
// banked from prior running segments, and - only while not paused - we
// add the time since the current segment's startedAt.
function getLockInElapsedSeconds(challenge) {
  const accumulated = challenge.accumulatedSeconds || 0;
  if (challenge.isPaused || challenge.isOnBreak) return accumulated;
  return accumulated + Math.floor((Date.now() - new Date(challenge.startedAt).getTime()) / 1000);
}

function getLockInBreakElapsedSeconds(challenge) {
  const accumulated = challenge.breakAccumulatedSeconds || 0;
  if (challenge.isPaused || !challenge.breakStartedAt) return accumulated;
  return accumulated + Math.floor((Date.now() - new Date(challenge.breakStartedAt).getTime()) / 1000);
}

function getDefaultLockInBreakSchedule(targetMinutes) {
  const midpoint = Math.floor(targetMinutes / 2);
  return targetMinutes > 1 && midpoint < targetMinutes
    ? [{ atMinutes: midpoint, durationMinutes: 5 }]
    : [];
}

function getMaximumLockInBreaks(targetMinutes) {
  return targetMinutes >= 60 ? 3 : 1;
}

function normalizeLockInBreakSchedule(schedule, targetMinutes) {
  if (!Array.isArray(schedule) || schedule.length > getMaximumLockInBreaks(targetMinutes)) return null;
  const normalized = schedule.map((item) => ({
    atMinutes: Number(item?.atMinutes),
    durationMinutes: Number(item?.durationMinutes),
  }));
  if (normalized.some(({ atMinutes, durationMinutes }) =>
    !Number.isInteger(atMinutes) ||
    atMinutes < 1 ||
    atMinutes >= targetMinutes ||
    !Number.isInteger(durationMinutes) ||
    durationMinutes < 1 ||
    durationMinutes > 60
  )) return null;
  if (new Set(normalized.map((item) => item.atMinutes)).size !== normalized.length) return null;
  return normalized.sort((a, b) => a.atMinutes - b.atMinutes);
}

function getNextScheduledLockInBreak(challenge) {
  if (!state.preferences.automaticLockInBreaksEnabled) return null;
  if (Array.isArray(challenge.breakSchedule)) {
    const nextBreak = challenge.breakSchedule[Number(challenge.breaksTaken) || 0];
    return nextBreak
      ? { ...nextBreak, atSeconds: nextBreak.atMinutes * 60 }
      : null;
  }
  if (!challenge.breaksEnabled) return null;
  return {
    atSeconds: Number(challenge.nextBreakAtSeconds) || 25 * 60,
    durationMinutes: Number(challenge.breakDurationMinutes) || 5,
  };
}

function getLockInBreakScheduleSummary(schedule) {
  if (!schedule.length) return "No breaks planned";
  const count = schedule.length;
  const times = schedule.map((item) => `${item.atMinutes} min`).join(", ");
  return `${count} ${count === 1 ? "break" : "breaks"} · ${times}`;
}

function renderLockInBreakScheduleRows(schedule, targetMinutes) {
  return schedule.map((item, index) => `
    <div class="lockin-break-row" data-break-index="${index}">
      <label for="lockin-break-at-${index}">
        <span class="lockin-break-row__label">Break ${index + 1} · starts at</span>
        <span class="lockin-break-row__input">
          <input id="lockin-break-at-${index}" type="number" min="1" max="${Math.max(1, targetMinutes - 1)}" step="1" value="${item.atMinutes}" data-break-at aria-label="Break ${index + 1} start time in minutes">
          <span>min</span>
        </span>
      </label>
      <label for="lockin-break-duration-${index}">
        <span class="lockin-break-row__label">Rest for</span>
        <span class="lockin-break-row__input">
          <input id="lockin-break-duration-${index}" type="number" min="1" max="60" step="1" value="${item.durationMinutes}" data-break-duration aria-label="Break ${index + 1} duration in minutes">
          <span>min</span>
        </span>
      </label>
      <button type="button" class="btn-secondary btn-sm lockin-break-row__remove" data-remove-lockin-break="${index}" aria-label="Remove break ${index + 1}">Remove</button>
    </div>
  `).join("");
}

function renderLockInBreakSettings(targetMinutes) {
  const schedule = getDefaultLockInBreakSchedule(targetMinutes);
  const maximumBreaks = getMaximumLockInBreaks(targetMinutes);
  return `
    <details class="lockin-break-settings" id="lockin-break-settings">
      <summary>
        <span class="lockin-break-settings__heading">
          <strong>Break plan</strong>
          <span id="lockin-break-summary">${getLockInBreakScheduleSummary(schedule)}</span>
        </span>
        <span class="lockin-break-settings__toggle">
          <span>Set breaks</span>
          <span class="lockin-break-settings__chevron" aria-hidden="true">⌄</span>
        </span>
      </summary>
      <div class="lockin-break-settings__content">
        ${!state.preferences.automaticLockInBreaksEnabled
          ? `<p class="lockin-break-settings__hint">Automatic breaks are off in Settings. You can still take manual breaks.</p>`
          : shouldShowFirstRunGuidance()
          ? `<p class="lockin-break-settings__hint">Your first break starts halfway through. Set the timing and length that work for you.</p>`
          : ""}
        <div class="lockin-break-schedule" id="lockin-break-schedule-rows">
          ${renderLockInBreakScheduleRows(schedule, targetMinutes)}
        </div>
        <p class="lockin-break-error" id="lockin-break-error" role="alert" aria-live="polite"></p>
        <div class="lockin-break-settings__footer">
          <button type="button" class="btn-secondary lockin-break-add" id="lockin-break-add" ${targetMinutes < 2 ? "disabled" : ""}>
            <span aria-hidden="true">+</span> ${schedule.length ? "Add another break" : "Add a break"}
          </button>
          <small>${targetMinutes >= 60 ? `Up to ${maximumBreaks} breaks for this session.` : "One break is available for sessions under 60 minutes."}</small>
        </div>
      </div>
    </details>
  `;
}

function startLockIn(title, targetMinutes, difficulty = "medium", quietFocusEnabled = state.preferences.blockNotificationsDuringLockIn, breakSchedule = []) {
  const result = validateText(title, {
    ...VALIDATION_RULES.challengeTitle,
    fieldName: "Session title",
  });

  if (!result.isValid) {
    return { ok: false, error: result.errorMessage };
  }

  if (getActiveLockIn()) {
    return { ok: false, error: "Finish or cancel your current session first." };
  }

  const minutes = Math.min(240, Math.max(1, parseInt(targetMinutes, 10) || 0));
  if (!minutes) {
    return { ok: false, error: "Enter a valid number of minutes." };
  }
  const normalizedBreakSchedule = normalizeLockInBreakSchedule(breakSchedule, minutes);
  if (!normalizedBreakSchedule) {
    return { ok: false, error: "Set distinct break times before the session and choose a break length from 1 to 60 minutes." };
  }
  const effectiveBreakSchedule = state.preferences.automaticLockInBreaksEnabled
    ? normalizedBreakSchedule
    : [];

  const finalDifficulty = DIFFICULTY_CONFIG[difficulty] ? difficulty : "medium";
  state.preferences.lastLockInDuration = minutes;
  state.preferences.blockNotificationsDuringLockIn = Boolean(quietFocusEnabled);

  const newSession = {
    id: generateId(),
    title: result.value,
    difficulty: finalDifficulty,
    xpValue: computeLockInXp(minutes, minutes, finalDifficulty),
    category: "lockin",
    recurrence: "none",
    scheduledDate: getTodayDateString(),
    completed: false,
    archived: false,
    dateCreated: new Date().toISOString(),
    isLockIn: true,
    targetMinutes: minutes,
    startedAt: new Date().toISOString(),
    accumulatedSeconds: 0,
    isPaused: false,
    breaksEnabled: effectiveBreakSchedule.length > 0,
    breakSchedule: effectiveBreakSchedule,
    breakEveryMinutes: 25,
    nextBreakAtSeconds: effectiveBreakSchedule[0] ? effectiveBreakSchedule[0].atMinutes * 60 : 0,
    breaksTaken: 0,
    isOnBreak: false,
    breakIsScheduled: false,
    breakStartedAt: null,
    breakAccumulatedSeconds: 0,
    breakDurationMinutes: 5,
    wasInterrupted: false,
    notifiedAtTarget: false,
    notifiedOvertimeIntervals: 0,
    actualMinutes: null,
    sessionNote: "",
    sessionNoteColor: getRandomLockInNoteColor(),
  };

  state.challenges.push(newSession);
  saveState();
  return { ok: true };
}

function pauseLockIn(id) {
  const challenge = state.challenges.find((c) => c.id === id);
  if (!challenge || !isRunningLockIn(challenge) || challenge.isPaused) return;
  if (challenge.isOnBreak) {
    challenge.breakAccumulatedSeconds = getLockInBreakElapsedSeconds(challenge);
    challenge.breakStartedAt = null;
  } else {
    challenge.accumulatedSeconds = getLockInElapsedSeconds(challenge);
  }
  challenge.isPaused = true;
  saveState();
}

function resumeLockIn(id) {
  const challenge = state.challenges.find((c) => c.id === id);
  if (!challenge || !isRunningLockIn(challenge) || !challenge.isPaused) return;
  if (challenge.isOnBreak) challenge.breakStartedAt = new Date().toISOString();
  else challenge.startedAt = new Date().toISOString();
  challenge.isPaused = false;
  challenge.wasInterrupted = false;
  saveState();
}

function startLockInBreak(id, scheduled = false) {
  const challenge = state.challenges.find((item) => item.id === id);
  if (!challenge || !isRunningLockIn(challenge) || challenge.isPaused || challenge.isOnBreak) return false;
  const scheduledBreak = scheduled ? getNextScheduledLockInBreak(challenge) : null;
  if (scheduled && !scheduledBreak) return false;
  challenge.accumulatedSeconds = getLockInElapsedSeconds(challenge);
  challenge.isOnBreak = true;
  challenge.isPaused = false;
  challenge.breakIsScheduled = Boolean(scheduledBreak);
  challenge.breakDurationMinutes = scheduledBreak
    ? scheduledBreak.durationMinutes
    : 5;
  challenge.breakStartedAt = new Date().toISOString();
  challenge.breakAccumulatedSeconds = 0;
  challenge.wasInterrupted = false;
  if (challenge.breaksEnabled && !Array.isArray(challenge.breakSchedule)) {
    challenge.nextBreakAtSeconds =
      challenge.accumulatedSeconds + (Number(challenge.breakEveryMinutes) || 25) * 60;
  }
  saveState();
  notifyLockInLifecycle(
    scheduledBreak
      ? `Your ${challenge.breakDurationMinutes}-minute break has started.`
      : `Your break has started. Focus resumes when you're ready.`,
    `questify-lockin-break-start-${challenge.id}-${Date.parse(challenge.breakStartedAt)}`
  );
  return true;
}

function finishLockInBreak(id) {
  const challenge = state.challenges.find((item) => item.id === id);
  if (!challenge || !isRunningLockIn(challenge) || !challenge.isOnBreak) return false;
  const breakEventId = Date.parse(challenge.breakStartedAt || "") || Date.now();
  challenge.isOnBreak = false;
  challenge.isPaused = false;
  challenge.breakStartedAt = null;
  challenge.breakAccumulatedSeconds = 0;
  challenge.startedAt = new Date().toISOString();
  challenge.wasInterrupted = false;
  const hasExplicitSchedule = Array.isArray(challenge.breakSchedule);
  if (challenge.breakIsScheduled || (!hasExplicitSchedule && challenge.breaksEnabled)) {
    challenge.breaksTaken = (challenge.breaksTaken || 0) + 1;
  }
  challenge.breakIsScheduled = false;
  if (hasExplicitSchedule) {
    const nextBreak = getNextScheduledLockInBreak(challenge);
    challenge.nextBreakAtSeconds = nextBreak ? nextBreak.atSeconds : 0;
  } else if (challenge.breaksEnabled) {
    challenge.nextBreakAtSeconds =
      challenge.accumulatedSeconds + (Number(challenge.breakEveryMinutes) || 25) * 60;
  }
  saveState();
  notifyLockInLifecycle(
    "Your break has ended. Lock In focus has resumed.",
    `questify-lockin-break-end-${challenge.id}-${breakEventId}`
  );
  renderView();
  return true;
}

function addLockInTime(id, extraMinutes) {
  const challenge = state.challenges.find((c) => c.id === id);
  if (!challenge || !isRunningLockIn(challenge)) return;
  challenge.targetMinutes = Math.min(480, challenge.targetMinutes + extraMinutes);
  // Allow a fresh "time's up" notification once the new, later target is reached.
  challenge.notifiedAtTarget = false;
  challenge.notifiedOvertimeIntervals = 0;
  saveState();
}

function finishLockIn(id) {
  const challenge = state.challenges.find((c) => c.id === id);
  if (!challenge || challenge.completed) return;

  const keepPinnedTimer = pictureInPictureItems.some((item) =>
    item.kind === "timer" && item.id === id
  );
  const elapsedSec = getLockInElapsedSeconds(challenge);
  challenge.actualMinutes = Math.max(1, Math.round(elapsedSec / 60));
  challenge.xpValue = computeLockInXp(challenge.targetMinutes, challenge.actualMinutes, challenge.difficulty);
  delete challenge.sessionNote;
  delete challenge.sessionNoteColor;
  delete challenge.savedNoteId;
  completeChallenge(id);
  stopLockInTicker();
  removeItemFromAllFloatingPopups({ kind: "timer", id });
  removeItemFromAllFloatingPopups({ kind: "session-note", id });
  if (!keepPinnedTimer) closeLockInPictureInPicture();
  if (getFloatingWidget("timer")?.id === id) setFloatingWidget("timer", null);
  closeSessionNotePictureInPicture();
  if (getFloatingWidget("note")?.kind === "session" && getFloatingWidget("note")?.id === id) {
    setFloatingWidget("note", null);
  }
  if (keepPinnedTimer) renderPictureInPictureContent();
}

function cancelLockIn(id) {
  const active = state.challenges.find((challenge) => challenge.id === id);
  deleteChallenge(id);
  stopLockInTicker();
  removeItemFromAllFloatingPopups({ kind: "timer", id });
  removeItemFromAllFloatingPopups({ kind: "session-note", id });
  closeLockInPictureInPicture();
  if (getFloatingWidget("timer")?.id === id) setFloatingWidget("timer", null);
  closeSessionNotePictureInPicture();
  if (getFloatingWidget("note")?.kind === "session" && getFloatingWidget("note")?.id === id) {
    setFloatingWidget("note", null);
  }
}

function setBlockNotificationsDuringLockIn(enabled) {
  state.preferences.blockNotificationsDuringLockIn = Boolean(enabled);
  saveState();
}

function setAutomaticLockInBreaksEnabled(enabled) {
  state.preferences.automaticLockInBreaksEnabled = Boolean(enabled);
  saveState();
}

function updateLockInClockDial(dial, progressPercent) {
  const clampedPercent = Math.min(100, Math.max(0, progressPercent));
  const activeTickCount = Math.ceil(24 * clampedPercent / 100);
  dial.querySelectorAll("[data-lockin-clock-tick]").forEach((tick, index) => {
    tick.classList.toggle("is-active", index < activeTickCount);
  });
  const marker = dial.querySelector("#lockin-clock-marker");
  if (marker) {
    const angle = (clampedPercent / 100) * Math.PI * 2;
    marker.setAttribute("cx", String(120 + Math.sin(angle) * 102));
    marker.setAttribute("cy", String(120 - Math.cos(angle) * 102));
  }
  dial.setAttribute("aria-valuenow", String(Math.round(clampedPercent)));
}

// Updates the live timer DOM directly (rather than a full renderView())
// so the countdown can tick every second without disrupting focus/typing
// elsewhere on the page. Self-stops once there's no active session or
// its own elements are no longer on screen.
function updateLockInTimerDisplay() {
  const active = getActiveLockIn();
  const timeEl = document.getElementById("lockin-timer");
  const timeUnitEl = document.querySelector(".lockin-timer__unit");
  const statusEl = document.getElementById("lockin-status");
  const progressEl = document.getElementById("lockin-progress-fill");
  const xpEl = document.getElementById("lockin-xp-preview");
  const pauseBtn = document.getElementById("lockin-pause-btn");
  const usesMinuteDial = Boolean(document.querySelector(".lockin-focus-clock__dial"));

  if (!active) {
    stopLockInTicker();
    return;
  }

  if (pauseBtn) pauseBtn.textContent = active.isPaused ? "Resume" : "Pause";

  const elapsedSec = getLockInElapsedSeconds(active);
  const targetSec = active.targetMinutes * 60;
  const overBy = elapsedSec - targetSec;
  const remainingSec = Math.max(0, targetSec - elapsedSec);
  const nextScheduledBreak = getNextScheduledLockInBreak(active);
  if (
    !active.isPaused &&
    !active.isOnBreak &&
    nextScheduledBreak &&
    elapsedSec >= nextScheduledBreak.atSeconds &&
    elapsedSec < targetSec
  ) {
    startLockInBreak(active.id, true);
    renderView();
    return;
  }
  const projectedXp = computeLockInXp(active.targetMinutes, Math.max(1, Math.round(elapsedSec / 60)), active.difficulty);
  const progressPercent = Math.min(100, (elapsedSec / targetSec) * 100);

  if (active.isOnBreak) {
    const breakDurationSeconds = (Number(active.breakDurationMinutes) || 5) * 60;
    const breakRemainingSeconds = Math.max(0, breakDurationSeconds - getLockInBreakElapsedSeconds(active));
    if (timeEl) {
      timeEl.textContent = usesMinuteDial
        ? String(Math.ceil(breakRemainingSeconds / 60))
        : `${formatLockInClock(breakRemainingSeconds)} break remaining`;
    }
    if (timeUnitEl) timeUnitEl.textContent = "min";
    if (statusEl) {
      statusEl.textContent = active.isPaused ? "Break paused" : "On a short break";
      statusEl.classList.toggle("is-paused", active.isPaused);
      statusEl.classList.remove("is-overtime");
    }
    if (progressEl) {
      const breakProgress = Math.min(100, (getLockInBreakElapsedSeconds(active) / breakDurationSeconds) * 100);
      if (progressEl.matches(".lockin-focus-clock__dial")) {
        updateLockInClockDial(progressEl, breakProgress);
      } else if (progressEl.tagName.toLowerCase() === "circle") {
        progressEl.style.strokeDashoffset = String((2 * Math.PI * 48) * (1 - breakProgress / 100));
      } else {
        progressEl.style.width = `${breakProgress}%`;
      }
      progressEl.closest("svg")?.setAttribute("aria-valuenow", String(Math.round(breakProgress)));
    }
    if (breakRemainingSeconds === 0 && !active.isPaused) {
      finishLockInBreak(active.id);
      return;
    }
    if (xpEl) xpEl.textContent = `~${projectedXp} XP so far`;
    updateLockInPictureInPicture(active, elapsedSec);
    updateLockInPictureInPictureButton();
    const floatingTimer = document.getElementById("floating-lockin-timer-value");
    if (floatingTimer) {
      floatingTimer.textContent = active.isPaused
        ? `Break paused · ${formatLockInClock(breakRemainingSeconds)}`
        : `${formatLockInClock(breakRemainingSeconds)} break`;
    }
    const floatingPause = document.querySelector("[data-floating-timer-pause]");
    if (floatingPause) floatingPause.textContent = active.isPaused ? "Resume" : "Pause";
    return;
  }

  if (overBy >= 0) {
    if (timeEl) {
      timeEl.textContent = usesMinuteDial
        ? "0"
        : overBy === 0
        ? "Focus block complete"
        : `${formatLockInClock(overBy)} overtime`;
    }
    if (timeUnitEl) timeUnitEl.textContent = "min";
    if (statusEl) {
      statusEl.textContent = active.isPaused
        ? "Paused (in overtime)"
        : overBy === 0
        ? "Focus block complete"
        : `Overtime · ${formatLockInClock(overBy)}`;
      statusEl.classList.toggle("is-overtime", !active.isPaused);
      statusEl.classList.toggle("is-paused", active.isPaused);
    }
    if (progressEl) {
      if (progressEl.matches(".lockin-focus-clock__dial")) {
        updateLockInClockDial(progressEl, 100);
      } else if (progressEl.tagName.toLowerCase() === "circle") {
        progressEl.style.strokeDashoffset = "0";
      } else {
        progressEl.style.width = "100%";
      }
      progressEl.closest("svg")?.setAttribute("aria-valuenow", "100");
    }

    if (!active.notifiedAtTarget && !active.isPaused) {
      active.notifiedAtTarget = true;
      active.notifiedOvertimeIntervals = 0;
      saveState();
      if (overBy < 15 * 60) {
        notifyLockInLifecycle(
          `Lock In time's up for "${active.title}" - you can keep going!`,
          `questify-lockin-target-${active.id}-${active.targetMinutes}`
        );
        if (!areQuestifyNotificationsMuted()) triggerCompletionFeedback();
      }
    }
    const overtimeIntervals = Math.floor(overBy / (15 * 60));
    const lastNotifiedInterval = Number.isFinite(active.notifiedOvertimeIntervals)
      ? active.notifiedOvertimeIntervals
      : 0;
    if (!active.isPaused && overtimeIntervals > lastNotifiedInterval) {
      active.notifiedOvertimeIntervals = overtimeIntervals;
      saveState();
      notifyLockInLifecycle(
        `Lock In is still going for "${active.title}" — ${formatLockInClock(overBy)} overtime.`,
        `questify-lockin-overtime-${active.id}-${active.targetMinutes}-${overtimeIntervals}`
      );
    }
  } else {
    if (timeEl) {
      timeEl.textContent = usesMinuteDial
        ? String(Math.ceil(remainingSec / 60))
        : `${formatLockInClock(remainingSec)} remaining`;
    }
    if (timeUnitEl) timeUnitEl.textContent = "min";
    if (statusEl) {
      statusEl.textContent = active.isPaused ? "Paused" : "Locked in...";
      statusEl.classList.remove("is-overtime");
      statusEl.classList.toggle("is-paused", active.isPaused);
    }
    if (progressEl) {
      if (progressEl.matches(".lockin-focus-clock__dial")) {
        updateLockInClockDial(progressEl, progressPercent);
      } else if (progressEl.tagName.toLowerCase() === "circle") {
        progressEl.style.strokeDashoffset = String((2 * Math.PI * 48) * (1 - progressPercent / 100));
      } else {
        progressEl.style.width = `${progressPercent}%`;
      }
      progressEl.closest("svg")?.setAttribute("aria-valuenow", String(Math.round(progressPercent)));
    }
  }

  if (xpEl) xpEl.textContent = `~${projectedXp} XP so far`;
  updateLockInPictureInPicture(active, elapsedSec);
  updateLockInPictureInPictureButton();
  const floatingTimer = document.getElementById("floating-lockin-timer-value");
  if (floatingTimer) {
    floatingTimer.textContent = active.isPaused
      ? `Paused · ${formatLockInClock(remainingSec)}`
      : remainingSec > 0
      ? `${formatLockInClock(remainingSec)} remaining`
      : `${formatLockInClock(overBy)} overtime`;
  }
  const floatingPause = document.querySelector("[data-floating-timer-pause]");
  if (floatingPause) floatingPause.textContent = active.isPaused ? "Resume" : "Pause";
  if (isFloatingPopupWindow) {
    syncFloatingPopupEditors();
    if (floatingPictureInPictureWindow && !floatingPictureInPictureWindow.closed) {
      syncFloatingPopupEditors(floatingPictureInPictureWindow.document);
    }
  }
}

function startLockInTicker() {
  stopLockInTicker();
  lockInIntervalId = setInterval(updateLockInTimerDisplay, 1000);
  updateLockInTimerDisplay();
}

function stopLockInTicker() {
  if (lockInIntervalId) {
    clearInterval(lockInIntervalId);
    lockInIntervalId = null;
  }
}

function handleLockInPageHide() {
  const active = getActiveLockIn();
  if (!active || active.isPaused) return;

  if (active.isOnBreak) {
    active.breakAccumulatedSeconds = getLockInBreakElapsedSeconds(active);
    active.breakStartedAt = null;
  } else {
    active.accumulatedSeconds = getLockInElapsedSeconds(active);
  }
  active.isPaused = true;
  active.wasInterrupted = true;
  saveState();
  stopLockInTicker();
}

function renderLockInExitDialog() {
  const active = getActiveLockIn();
  if (!active?.wasInterrupted) return "";

  return `
    <div class="modal-overlay lockin-exit-overlay">
      <section class="modal-card card lockin-exit-dialog" role="dialog" aria-modal="true" aria-labelledby="lockin-exit-title" aria-describedby="lockin-exit-description">
        <div class="lockin-exit-dialog__icon" aria-hidden="true">${renderAppIcon("clock")}</div>
        <p class="dashboard-section__eyebrow">YOUR FOCUS SESSION</p>
        <h2 id="lockin-exit-title">Your Lock In was paused</h2>
        <p id="lockin-exit-description" class="text-muted">
          The timer stopped when you left. Cancel the timer, finish your session, or leave it paused.
        </p>
        <div class="lockin-exit-dialog__actions">
          <button type="button" class="btn-secondary" data-lockin-exit-action="cancel">Cancel timer &amp; exit</button>
          <button type="button" class="btn" data-lockin-exit-action="finish">Finish session</button>
          <button type="button" class="btn-secondary" data-lockin-exit-action="quit">Leave with timer paused</button>
          <button type="button" class="btn-secondary" data-lockin-exit-action="resume">Return and continue Lock In</button>
        </div>
      </section>
    </div>
  `;
}

function attachLockInExitDialogHandlers() {
  const dialog = document.querySelector(".lockin-exit-dialog");
  if (!dialog) return;

  dialog.querySelectorAll("[data-lockin-exit-action]").forEach((button) => {
    button.addEventListener("click", () => {
      const active = getActiveLockIn();
      if (!active) return;

      switch (button.dataset.lockinExitAction) {
        case "cancel":
          cancelLockIn(active.id);
          navigateTo("dashboard");
          break;
        case "finish":
          finishLockIn(active.id);
          navigateTo("dashboard");
          break;
        case "quit":
          active.wasInterrupted = false;
          saveState();
          navigateTo("dashboard");
          break;
        case "resume":
          resumeLockIn(active.id);
          navigateTo("lockin");
          break;
        default:
          console.error(`Unknown Lock In exit action: "${button.dataset.lockinExitAction}"`);
      }
    });
  });
  const overlay = dialog.closest(".modal-overlay");
  overlay?.addEventListener("click", (event) => {
    if (event.target === overlay) {
      dialog.querySelector("[data-lockin-exit-action='quit']")?.click();
    }
  });
  dialog.querySelector("[data-lockin-exit-action='quit']")?.focus();
}

window.addEventListener("beforeunload", (event) => {
  if (isLockInFocusWindow || isStickyNoteWindow || isLockInTimerWindow ||
      isSessionNoteWindow || isFloatingPopupWindow) return;
  const active = getActiveLockIn();
  if (!active || active.isPaused) return;

  event.preventDefault();
  event.returnValue = "";
});

window.addEventListener("pagehide", () => {
  if (isLockInFocusWindow || isStickyNoteWindow || isLockInTimerWindow ||
      isSessionNoteWindow || isFloatingPopupWindow) return;
  handleLockInPageHide();
});
window.addEventListener("pagehide", () => {
  if (!isFloatingPopupWindow) return;
  floatingPictureInPictureWindow?.close();
  deleteFloatingPopupGroup(floatingPopupId);
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted && getActiveLockIn()?.wasInterrupted) renderView();
});

// -------------------------------------
// Leveling: pure functions
// -------------------------------------
function xpRequiredForLevel(level) {
  return level * CONFIG.XP_PER_LEVEL_MULTIPLIER;
}

function calculateLevel(totalXp) {
  let level = 1;
  let xpRemaining = totalXp;

  while (xpRemaining >= xpRequiredForLevel(level)) {
    xpRemaining -= xpRequiredForLevel(level);
    level++;
  }

  return level;
}

function xpIntoCurrentLevel(totalXp) {
  let level = 1;
  let xpRemaining = totalXp;

  while (xpRemaining >= xpRequiredForLevel(level)) {
    xpRemaining -= xpRequiredForLevel(level);
    level++;
  }

  return xpRemaining;
}

function awardXp(amount, opts = {}) {
  const levelBefore = state.user.level;

  state.user.xp += amount;
  state.user.level = calculateLevel(state.user.xp);

  if (!opts.skipSave) saveState();

  if (state.user.level > levelBefore) {
    addNotification(`Level Up! You reached Level ${state.user.level}`, "award");
  }
}

// -------------------------------------
// Streaks: date helpers
// -------------------------------------
function getTodayDateString() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getDaysBetween(dateStr1, dateStr2) {
  const d1 = new Date(`${dateStr1}T00:00:00`);
  const d2 = new Date(`${dateStr2}T00:00:00`);
  const msPerDay = 1000 * 60 * 60 * 24;
  return Math.round((d2 - d1) / msPerDay);
}

// Returns "YYYY-MM-DD" for today shifted by `offsetDays` (can be negative)
function getDateStringWithOffset(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// Turns a "YYYY-MM-DD" into a friendly label: "Today", "Tomorrow",
// "Yesterday", or "Aug 15" for anything further out.
function formatScheduledDateLabel(dateStr) {
  // Validate and sanitize date string
  if (!dateStr || typeof dateStr !== "string") {
    return "Today";
  }
  
  if (dateStr === getTodayDateString()) return "Today";
  if (dateStr === getDateStringWithOffset(1)) return "Tomorrow";
  if (dateStr === getDateStringWithOffset(-1)) return "Yesterday";
  
  try {
    const d = new Date(`${dateStr}T00:00:00`);
    if (isNaN(d.getTime())) return "Today";
    return `${CALENDAR_MONTH_NAMES[d.getMonth()].slice(0, 3)} ${d.getDate()}`;
  } catch (e) {
    return "Today";
  }
}

function updateStreak() {
  const today = getTodayDateString();
  const lastDate = state.user.lastCompletedDate;

  if (!lastDate) {
    state.user.streak = 1;
  } else {
    const daysGap = getDaysBetween(lastDate, today);

    if (daysGap === 0) {
      // already completed something today - streak unchanged
    } else if (daysGap === 1) {
      state.user.streak += 1;
    } else if (daysGap > 1) {
      state.user.streak = 1;
    }
  }

  state.user.lastCompletedDate = today;
}

// -------------------------------------
// Badges: definitions (rules as data)
// -------------------------------------
// Each badge carries a tier that reflects the effort needed to earn it.
const BADGES = [
  // ============= EASY (11) - quick wins that also introduce features =============
  {
    id: "first-challenge",
    tier: "easy",
    name: "First Step",
    description: "Complete your first challenge",
    icon: "🧩",
    condition: (s) => getCompletedChallenges(s).length >= 1,
  },
  {
    id: "first-lockin",
    tier: "easy",
    name: "Locked In",
    description: "Complete your first Lock In session",
    icon: "🔒",
    condition: (s) => getCompletedLockIns(s).length >= 1,
  },
  {
    id: "five-challenges",
    tier: "easy",
    name: "Getting Started",
    description: "Reach 5 total wins across habits and challenges",
    icon: "⭐",
    condition: (s) => getTotalWins(s) >= 5,
  },
  {
    id: "streak-3",
    tier: "easy",
    name: "On a Roll",
    description: "Reach a 3-day streak",
    icon: "🔥",
    condition: (s) => s.user.streak >= 3,
  },
  {
    id: "first-recurring",
    tier: "easy",
    name: "Habit Loop",
    description: "Keep one daily habit or recurring challenge going for 3 days",
    icon: "🔁",
    condition: (s) =>
      s.challenges.some((c) => c.completed && c.recurrence && c.recurrence !== "none") ||
      (s.habits || []).some((habit) => getHabitStreakStats(habit).longest >= 3),
  },
  {
    id: "first-archive",
    tier: "easy",
    name: "Tidy Up",
    description: "Archive a completed challenge",
    icon: "🗂️",
    condition: (s) => s.challenges.some((c) => c.archived),
  },
  {
    id: "first-planned",
    tier: "easy",
    name: "Planner",
    description: "Schedule a challenge for a future date",
    icon: "🗓️",
    condition: (s) =>
      s.challenges.some((c) => c.scheduledDate && c.dateCreated && c.scheduledDate > c.dateCreated.slice(0, 10)),
  },
  {
    id: "category-explorer",
    tier: "medium",
    name: "Explorer",
    description: "Complete challenges or habits in 3 different categories",
    icon: "🧭",
    condition: (s) => {
      const counts = { ...getCategoryCompletionCounts(s) };
      Object.entries(getHabitCategoryCompletionCounts(s)).forEach(([category, total]) => {
        counts[category] = (counts[category] || 0) + total;
      });
      return Object.keys(counts).filter((k) => k !== "lockin").length >= 3;
    },
  },
  {
    id: "level-2",
    tier: "easy",
    name: "Leveling Up",
    description: "Reach Level 2",
    icon: "🆙",
    condition: (s) => s.user.level >= 2,
  },
  {
    id: "goal-setter",
    tier: "easy",
    name: "Goal Setter",
    description: "Set a custom daily goal",
    icon: "🏁",
    condition: (s) => (s.user.dailyGoal || CONFIG.DEFAULT_DAILY_GOAL) !== CONFIG.DEFAULT_DAILY_GOAL,
  },
  {
    id: "first-daily-habit",
    tier: "easy",
    name: "Daily Ritual",
    description: "Complete your first daily habit",
    icon: "🌿",
    condition: (s) => getTotalHabitCompletions(s) >= 1,
  },
  {
    id: "habit-5-checkins",
    tier: "easy",
    name: "Rooted",
    description: "Log 5 daily habit check-ins",
    icon: "🪴",
    condition: (s) => getTotalHabitCompletions(s) >= 5,
  },

  // ============= Win and consistency milestones =============

  // --- Challenge count milestones ---
  {
    id: "ten-challenges",
    tier: "medium",
    name: "Building Momentum",
    description: "Reach 10 total wins across habits and challenges",
    icon: "🔟",
    condition: (s) => getTotalWins(s) >= 10,
  },
  {
    id: "twenty-challenges",
    tier: "medium",
    name: "Dedicated",
    description: "Reach 25 total wins across habits and challenges",
    icon: "🏆",
    condition: (s) => getTotalWins(s) >= 25,
  },
  {
    id: "fifty-challenges",
    tier: "medium",
    name: "Unstoppable",
    description: "Reach 50 total wins across habits and challenges",
    icon: "🚴",
    condition: (s) => getTotalWins(s) >= 50,
  },
  {
    id: "hundred-challenges",
    tier: "hard",
    name: "Centurion",
    description: "Reach 100 total wins across habits and challenges",
    icon: "🛡️",
    condition: (s) => getTotalWins(s) >= 100,
  },
  {
    id: "two-fifty-challenges",
    tier: "hard",
    name: "Relentless",
    description: "Reach 250 total wins across habits and challenges",
    icon: "🎖️",
    condition: (s) => getTotalWins(s) >= 250,
  },
  {
    id: "five-hundred-challenges",
    tier: "hard",
    name: "Titan",
    description: "Reach 500 total wins across habits and challenges",
    icon: "🏅",
    condition: (s) => getTotalWins(s) >= 500,
  },

  // --- Level milestones ---
  {
    id: "level-5",
    tier: "medium",
    name: "Veteran",
    description: "Reach Level 4",
    icon: "👑",
    condition: (s) => s.user.level >= 4,
  },
  {
    id: "level-7",
    tier: "medium",
    name: "Seasoned",
    description: "Reach Level 6",
    icon: "🦅",
    condition: (s) => s.user.level >= 6,
  },
  {
    id: "level-10",
    tier: "medium",
    name: "Elite",
    description: "Reach Level 8",
    icon: "🔱",
    condition: (s) => s.user.level >= 8,
  },
  {
    id: "level-15",
    tier: "medium",
    name: "Master",
    description: "Reach Level 12",
    icon: "🌟",
    condition: (s) => s.user.level >= 12,
  },
  {
    id: "level-20",
    tier: "hard",
    name: "Legend",
    description: "Reach Level 20",
    icon: "🐉",
    condition: (s) => s.user.level >= 20,
  },
  {
    id: "level-25",
    tier: "hard",
    name: "Mythic",
    description: "Reach Level 25",
    icon: "🔮",
    condition: (s) => s.user.level >= 25,
  },
  {
    id: "level-30",
    tier: "hard",
    name: "Ascended",
    description: "Reach Level 30",
    icon: "🌌",
    condition: (s) => s.user.level >= 30,
  },
  {
    id: "level-40",
    tier: "hard",
    name: "Immortal",
    description: "Reach Level 40",
    icon: "⚔️",
    condition: (s) => s.user.level >= 40,
  },
  {
    id: "level-50",
    tier: "hard",
    name: "Godlike",
    description: "Reach Level 50",
    icon: "☀️",
    condition: (s) => s.user.level >= 50,
  },

  // --- Streak milestones ---
  {
    id: "streak-7",
    tier: "medium",
    name: "Week Warrior",
    description: "Reach a 6-day streak",
    icon: "🌞",
    condition: (s) => s.user.streak >= 6,
  },
  {
    id: "streak-14",
    tier: "medium",
    name: "Fortnight Focus",
    description: "Reach a 12-day streak",
    icon: "📅",
    condition: (s) => s.user.streak >= 12,
  },
  {
    id: "streak-30",
    tier: "medium",
    name: "Monthly Master",
    description: "Reach a 24-day streak",
    icon: "🏔️",
    condition: (s) => s.user.streak >= 24,
  },
  {
    id: "streak-60",
    tier: "hard",
    name: "Iron Will",
    description: "Reach a 60-day streak",
    icon: "⛓️",
    condition: (s) => s.user.streak >= 60,
  },
  {
    id: "streak-100",
    tier: "hard",
    name: "Unbreakable",
    description: "Reach a 100-day streak",
    icon: "💠",
    condition: (s) => s.user.streak >= 100,
  },
  {
    id: "streak-365",
    tier: "hard",
    name: "Full Year",
    description: "Reach a 365-day streak",
    icon: "🎇",
    condition: (s) => s.user.streak >= 365,
  },

  // --- XP milestones ---
  {
    id: "xp-500",
    tier: "medium",
    name: "Century",
    description: "Earn 400 total XP",
    icon: "💯",
    condition: (s) => s.user.xp >= 400,
  },
  {
    id: "xp-1000",
    tier: "medium",
    name: "Grandmaster",
    description: "Earn 800 total XP",
    icon: "💎",
    condition: (s) => s.user.xp >= 800,
  },
  {
    id: "xp-2000",
    tier: "medium",
    name: "Overachiever",
    description: "Earn 1600 total XP",
    icon: "🧠",
    condition: (s) => s.user.xp >= 1600,
  },
  {
    id: "xp-5000",
    tier: "hard",
    name: "XP Hoarder",
    description: "Earn 5000 total XP",
    icon: "🪙",
    condition: (s) => s.user.xp >= 5000,
  },
  {
    id: "xp-10000",
    tier: "hard",
    name: "XP Legend",
    description: "Earn 10,000 total XP",
    icon: "✨",
    condition: (s) => s.user.xp >= 10000,
  },
  {
    id: "habit-week-streak",
    tier: "medium",
    name: "Ritual Keeper",
    description: "Complete at least one habit for 6 days in a row",
    icon: "🌱",
    condition: (s) => getLongestHabitStreak(s) >= 6,
  },
  {
    id: "habit-50-checkins",
    tier: "medium",
    name: "Habit Architect",
    description: "Log 25 daily habit check-ins",
    icon: "🧱",
    condition: (s) => getTotalHabitCompletions(s) >= 25,
  },
  {
    id: "habit-100-checkins",
    tier: "hard",
    name: "Steady Growth",
    description: "Log 100 daily habit check-ins",
    icon: "🌳",
    condition: (s) => getTotalHabitCompletions(s) >= 100,
  },
  {
    id: "habit-365-checkins",
    tier: "hard",
    name: "A Year of Rituals",
    description: "Log 365 daily habit check-ins",
    icon: "🏵️",
    condition: (s) => getTotalHabitCompletions(s) >= 365,
  },

  // --- Difficulty & variety ---
  {
    id: "challenge-crusher",
    tier: "medium",
    name: "Challenge Crusher",
    description: "Complete a Hard difficulty challenge",
    icon: "💪",
    condition: (s) => s.challenges.some((c) => c.completed && c.difficulty === "hard"),
  },
  {
    id: "well-rounded",
    tier: "medium",
    name: "Well Rounded",
    description: "Complete one Easy, Medium, and Hard challenge or habit check-in",
    icon: "🎯",
    condition: (s) => {
      const challengeCounts = getCompletionCountByDifficulty(s);
      const habitCounts = getHabitCompletionCountsByDifficulty(s);
      return ["easy", "medium", "hard"].every(
        (difficulty) => challengeCounts[difficulty] + habitCounts[difficulty] >= 1
      );
    },
  },
  {
    id: "easy-specialist",
    tier: "medium",
    name: "Easy Specialist",
    description: "Complete 8 Easy challenges or habit check-ins",
    icon: "🍀",
    condition: (s) => getCompletionCountByDifficulty(s).easy + getHabitCompletionCountsByDifficulty(s).easy >= 8,
  },
  {
    id: "medium-specialist",
    tier: "medium",
    name: "Medium Specialist",
    description: "Complete 8 Medium challenges or habit check-ins",
    icon: "🎲",
    condition: (s) => getCompletionCountByDifficulty(s).medium + getHabitCompletionCountsByDifficulty(s).medium >= 8,
  },
  {
    id: "hard-specialist",
    tier: "hard",
    name: "Hard Specialist",
    description: "Complete 10 Hard challenges or habit check-ins",
    icon: "🥋",
    condition: (s) => getCompletionCountByDifficulty(s).hard + getHabitCompletionCountsByDifficulty(s).hard >= 10,
  },
  {
    id: "hard-master",
    tier: "hard",
    name: "Hard Master",
    description: "Complete 25 Hard challenges or habit check-ins",
    icon: "🐺",
    condition: (s) => getCompletionCountByDifficulty(s).hard + getHabitCompletionCountsByDifficulty(s).hard >= 25,
  },

  // --- Time-based ---
  {
    id: "early-bird",
    tier: "medium",
    name: "Early Bird",
    description: "Complete a challenge before 8 AM",
    icon: "🌅",
    condition: (s) =>
      s.challenges.some((c) => {
        if (!c.completed || !c.dateCompleted) return false;
        return new Date(c.dateCompleted).getHours() < 8;
      }),
  },
  {
    id: "night-owl",
    tier: "medium",
    name: "Night Owl",
    description: "Complete a challenge after 10 PM",
    icon: "🦉",
    condition: (s) =>
      s.challenges.some((c) => {
        if (!c.completed || !c.dateCompleted) return false;
        return new Date(c.dateCompleted).getHours() >= 22;
      }),
  },
  {
    id: "around-the-clock",
    tier: "hard",
    name: "Around the Clock",
    description: "Earn both Early Bird and Night Owl",
    icon: "🕰️",
    condition: (s) => {
      const hasEarly = s.challenges.some(
        (c) => c.completed && c.dateCompleted && new Date(c.dateCompleted).getHours() < 8
      );
      const hasNight = s.challenges.some(
        (c) => c.completed && c.dateCompleted && new Date(c.dateCompleted).getHours() >= 22
      );
      return hasEarly && hasNight;
    },
  },
  {
    id: "weekend-warrior",
    tier: "easy",
    name: "Weekend Warrior",
    description: "Log wins on both a Saturday and a Sunday",
    icon: "🏖️",
    condition: (s) => {
      const days = new Set(
        [
          ...s.challenges
            .filter((c) => c.completed && c.dateCompleted)
            .map((c) => c.dateCompleted.slice(0, 10)),
          ...(s.habits || []).flatMap((habit) =>
            Array.isArray(habit.completedDates) ? habit.completedDates : []
          ),
        ].map((date) => new Date(`${date}T00:00:00`).getDay())
      );
      return days.has(0) && days.has(6);
    },
  },
  {
    id: "triple-threat",
    tier: "easy",
    name: "Triple Threat",
    description: "Complete 2 habit or challenge wins in a single day",
    icon: "⚡",
    condition: (s) => {
      const counts = {};
      s.challenges
        .filter((c) => c.completed && c.dateCompleted)
        .forEach((c) => {
          const d = c.dateCompleted.slice(0, 10);
          counts[d] = (counts[d] || 0) + 1;
        });
      (s.habits || []).forEach((habit) => {
        (Array.isArray(habit.completedDates) ? habit.completedDates : []).forEach((date) => {
          counts[date] = (counts[date] || 0) + 1;
        });
      });
      return Object.values(counts).some((count) => count >= 2);
    },
  },

  // --- Lock In ---
  {
    id: "lockin-veteran",
    tier: "medium",
    name: "Deep Focus",
    description: "Complete 8 Lock In sessions",
    icon: "🧘",
    condition: (s) => getCompletedLockIns(s).length >= 8,
  },
  {
    id: "lockin-marathoner",
    tier: "hard",
    name: "Marathoner",
    description: "Complete a Lock In session with a 90+ minute target",
    icon: "🏋️",
    condition: (s) => getCompletedLockIns(s).some((c) => c.targetMinutes >= 90),
  },
  {
    id: "lockin-overtime",
    tier: "hard",
    name: "Beyond the Bell",
    description: "Finish a Lock In session at least 30 minutes into overtime",
    icon: "⏰",
    condition: (s) => getMaxLockInOvertimeMinutes(s) >= 30,
  },
  {
    id: "lockin-century",
    tier: "hard",
    name: "Century of Focus",
    description: "Accumulate 500 total Lock In minutes",
    icon: "⏳",
    condition: (s) => getTotalLockInMinutes(s) >= 500,
  },

  // --- Recurring challenges ---
  {
    id: "recurring-streak-5",
    tier: "medium",
    name: "Habit Builder",
    description: "Complete 5 occurrences of the same recurring challenge",
    icon: "🔗",
    condition: (s) => getMaxRecurringCompletionStreak(s) >= 5,
  },

  // --- Archive ---
  {
    id: "archive-organizer",
    tier: "medium",
    name: "Organizer",
    description: "Archive 8 completed challenges",
    icon: "🗄️",
    condition: (s) => s.challenges.filter((c) => c.archived).length >= 8,
  },

  // --- Due-date urgency ---
  {
    id: "comeback",
    tier: "medium",
    name: "Comeback",
    description: "Complete a challenge after its due date",
    icon: "🔄",
    condition: (s) => hasCompletedAnOverdueChallenge(s),
  },

  // --- Categories ---
  {
    id: "category-balanced3",
    tier: "hard",
    name: "Well Balanced",
    description: "Complete at least 3 challenges or habit check-ins in every category",
    icon: "🎨",
    condition: (s) => {
      const counts = { ...getCategoryCompletionCounts(s) };
      Object.entries(getHabitCategoryCompletionCounts(s)).forEach(([category, total]) => {
        counts[category] = (counts[category] || 0) + total;
      });
      const topicCategories = Object.keys(CATEGORY_CONFIG).filter((id) => id !== "lockin");
      return topicCategories.every((cat) => (counts[cat] || 0) >= 3);
    },
  },

  // --- Daily goal ---
  {
    id: "goal-crusher",
    tier: "medium",
    name: "Goal Crusher",
    description: "Hit your daily goal",
    icon: "🏹",
    condition: (s) => getTodayCompletedCount(s) >= (s.user.dailyGoal || CONFIG.DEFAULT_DAILY_GOAL),
  },

  // --- Personalization ---
  {
    id: "theme-switcher",
    tier: "easy",
    name: "Palette Explorer",
    description: "Choose a new color theme",
    icon: "🌗",
    condition: (s) => s.preferences.theme !== "ocean",
  },
  {
    id: "reminder-enabled",
    tier: "easy",
    name: "Stay Alert",
    description: "Turn on daily reminders",
    icon: "🔔",
    condition: (s) => s.preferences.remindersEnabled === true,
  },
  {
    id: "tour-complete",
    tier: "easy",
    name: "Orientation Complete",
    description: "Finish the onboarding tour",
    icon: "🎓",
    condition: (s) => s.user.hasCompletedTour === true,
  },

  // --- Meta badges (badges about badges) ---
  {
    id: "badge-collector",
    tier: "medium",
    name: "Collector",
    description: "Unlock 10 badges",
    icon: "🎒",
    condition: (s) => s.unlockedBadgeIds.length >= 10,
  },
  {
    id: "badge-completionist",
    tier: "hard",
    name: "Completionist",
    description: "Unlock 25 badges",
    icon: "🗝️",
    condition: (s) => s.unlockedBadgeIds.length >= 25,
  },
];

const BADGE_DIFFICULTY_ORDER = [
  "first-daily-habit",
  "habit-5-checkins",
  "first-challenge",
  "five-challenges",
  "streak-3",
  "first-lockin",
  "first-recurring",
  "first-planned",
  "habit-week-streak",
  "habit-50-checkins",
  "ten-challenges",
  "twenty-challenges",
  "fifty-challenges",
  "level-5",
  "level-7",
  "level-10",
  "level-15",
  "streak-7",
  "streak-14",
  "streak-30",
  "xp-500",
  "xp-1000",
  "xp-2000",
  "habit-100-checkins",
  "habit-365-checkins",
  "hundred-challenges",
  "two-fifty-challenges",
  "five-hundred-challenges",
  "level-20",
  "level-25",
  "level-30",
  "level-40",
  "level-50",
  "streak-60",
  "streak-100",
  "streak-365",
  "xp-5000",
  "xp-10000",
];

function sortBadgesByDifficulty(badges) {
  return badges.slice().sort((a, b) => {
    const rankA = BADGE_DIFFICULTY_ORDER.indexOf(a.id);
    const rankB = BADGE_DIFFICULTY_ORDER.indexOf(b.id);
    if (rankA !== -1 && rankB !== -1) return rankA - rankB;
    if (rankA !== -1) return -1;
    if (rankB !== -1) return 1;
    return BADGES.indexOf(a) - BADGES.indexOf(b);
  });
}

function checkBadges(opts = {}) {
  BADGES.forEach((badge) => {
    const alreadyUnlocked = state.unlockedBadgeIds.includes(badge.id);
    if (alreadyUnlocked) return;

    if (badge.condition(state)) {
      state.unlockedBadgeIds.push(badge.id);
      addNotification(`Badge unlocked: ${badge.name}`, "award");
      triggerBadgeFeedback();
    }
  });

  if (!opts.skipSave) saveState();
}

function completeChallenge(id) {
  const challenge = state.challenges.find((c) => c.id === id);
  if (!challenge || challenge.completed) return;

  if (!challenge.isLockIn) {
    challenge.xpValue = getDifficultyConfig(challenge.difficulty).xpValue;
  }
  challenge.completed = true;
  challenge.dateCompleted = new Date().toISOString();
  awardXp(challenge.xpValue, { skipSave: true });
  updateStreak();
  checkBadges({ skipSave: true });

  if (challenge.recurrence && challenge.recurrence !== "none") {
    spawnNextRecurrence(challenge);
  }

  // Stop the Lock In ticker if this was an active Lock In session
  if (challenge.isLockIn && lockInIntervalId) {
    stopLockInTicker();
  }

  saveState();
  triggerCompletionFeedback();
}

// -------------------------------------
// Sound & haptics feedback
// -------------------------------------
// Lightweight WebAudio beeps - no external audio assets needed. Respects
// the user's Sound preference and is a total no-op if WebAudio is
// unavailable (older browsers) so it can never break core functionality.
let sharedAudioCtx = null;

function getAudioContext() {
  if (sharedAudioCtx) return sharedAudioCtx;
  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor) return null;
  sharedAudioCtx = new AudioCtor();
  return sharedAudioCtx;
}

function playTone(frequency, startDelaySec, durationSec, volume = 0.15) {
  if (!state.preferences.soundEnabled) return;
  const ctx = getAudioContext();
  if (!ctx) return;

  try {
    const oscillator = ctx.createOscillator();
    const gainNode = ctx.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = frequency;

    const startTime = ctx.currentTime + startDelaySec;
    gainNode.gain.setValueAtTime(0, startTime);
    gainNode.gain.linearRampToValueAtTime(volume, startTime + 0.02);
    gainNode.gain.exponentialRampToValueAtTime(0.001, startTime + durationSec);

    oscillator.connect(gainNode);
    gainNode.connect(ctx.destination);
    oscillator.start(startTime);
    oscillator.stop(startTime + durationSec + 0.05);
  } catch (err) {
    console.warn("Sound playback failed:", err);
  }
}

function vibrateDevice(pattern) {
  if (!state.preferences.hapticsEnabled) return;
  if (typeof navigator.vibrate === "function") {
    navigator.vibrate(pattern);
  }
}

function triggerCompletionFeedback() {
  playTone(660, 0, 0.12);
  playTone(880, 0.09, 0.18);
  vibrateDevice(30);
}

function triggerBadgeFeedback() {
  playTone(523, 0, 0.12);
  playTone(659, 0.1, 0.12);
  playTone(784, 0.2, 0.25);
  vibrateDevice([30, 40, 30]);
}

// A single light tick - for small in-session actions (pause, resume,
// add time) that need to feel acknowledged without the full fanfare
// reserved for actually finishing something.
function triggerActionFeedback() {
  playTone(740, 0, 0.08, 0.12);
  vibrateDevice(15);
}

// -------------------------------------
// Notifications: persistent log
// -------------------------------------
function addNotification(message, icon, { allowDuringQuiet = false } = {}) {
  if (areQuestifyNotificationsMuted() && !allowDuringQuiet) return;

  const notification = {
    id: generateId(),
    message,
    icon,
    timestamp: new Date().toISOString(),
    isRead: false,
  };

  state.notifications.unshift(notification);
  state.notifications = state.notifications.slice(0, CONFIG.MAX_NOTIFICATIONS);
  saveState();

  showToast(escapeHTML(message), "default", null, { allowDuringQuiet });
  renderNotifBell();
}

function notifyLockInLifecycle(message, tag) {
  addNotification(message, "clock", { allowDuringQuiet: true });
  void showSystemNotification("Questify · Lock In", message, tag);
}

async function showSystemNotification(title, body, tag, data = null) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return false;

  const options = {
    body,
    icon: "./favicon.png",
    badge: "./favicon-32.png",
    tag,
    renotify: false,
    ...(data ? { data } : {}),
  };
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    if (registration && typeof registration.showNotification === "function") {
      await registration.showNotification(title, options);
      return true;
    }
  } catch (error) {
    console.warn("Persistent Questify notification failed; trying the page notification API:", error);
  }

  try {
    new Notification(title, options);
    return true;
  } catch (error) {
    console.warn("Questify system notification could not be displayed:", error);
    return false;
  }
}

function areQuestifyNotificationsMuted() {
  return Boolean(state.preferences.blockNotificationsDuringLockIn && getActiveLockIn());
}

function markNotificationRead(id) {
  const notif = state.notifications.find((n) => n.id === id);
  if (!notif) return;
  notif.isRead = true;
  saveState();
  renderNotifBell();
}

function clearAllNotifications() {
  state.notifications = [];
  saveState();
  renderNotifBell();
}

function formatRelativeTime(isoString) {
  const diffMs = Date.now() - new Date(isoString).getTime();
  const diffMins = Math.floor(diffMs / 60000);

  if (diffMins < 1) return "just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}d ago`;
}

function renderNotifBell() {
  const badgeEl = document.getElementById("notif-badge");
  const listEl = document.getElementById("notif-list");
  const bellBtn = document.getElementById("notif-bell-btn");
  if (!badgeEl || !listEl) return;

  const unreadCount = state.notifications.filter((n) => !n.isRead).length;

  badgeEl.textContent = unreadCount > 9 ? "9+" : unreadCount;
  badgeEl.classList.toggle("is-hidden", unreadCount === 0);

  if (bellBtn) {
    bellBtn.setAttribute(
      "aria-label",
      unreadCount > 0 ? `Notifications, ${unreadCount} unread` : "Notifications"
    );
  }

  if (state.notifications.length === 0) {
    listEl.innerHTML = `<p class="notif-empty">No notifications yet.</p>`;
    return;
  }

  listEl.innerHTML = state.notifications
    .map(
      (n) => `
        <div class="notif-item ${n.isRead ? "" : "is-unread"}" data-id="${n.id}">
          <div class="notif-item__icon">${renderNotificationIcon(n.icon)}</div>
          <div>
            <div class="notif-item__message">${escapeHTML(n.message)}</div>
            <div class="notif-item__time">${formatRelativeTime(n.timestamp)}</div>
          </div>
        </div>
      `
    )
    .join("");
}

function initNotifBell() {
  // Only attach once to prevent memory leaks
  if (attachedHandlers.notifBell) return;

  const bellBtn = document.getElementById("notif-bell-btn");
  const panel = document.getElementById("notif-panel");
  const clearBtn = document.getElementById("notif-clear-btn");
  const listEl = document.getElementById("notif-list");

  if (!bellBtn || !panel || !clearBtn || !listEl) return;
  attachedHandlers.notifBell = true;

  document.body.appendChild(panel);

  const positionPanel = () => {
    if (panel.classList.contains("is-hidden")) return;

    const bellRect = bellBtn.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const margin = 12;
    const left = Math.max(
      margin,
      Math.min(bellRect.right - panelRect.width, window.innerWidth - panelRect.width - margin)
    );
    const below = bellRect.bottom + 8;
    const top = below + panelRect.height <= window.innerHeight - margin
      ? below
      : Math.max(margin, bellRect.top - panelRect.height - 8);

    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.right = "auto";
    panel.style.bottom = "auto";
  };

  bellBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const isNowHidden = panel.classList.toggle("is-hidden");
    bellBtn.setAttribute("aria-expanded", String(!isNowHidden));
    if (!isNowHidden) positionPanel();
  });

  window.addEventListener("resize", positionPanel);
  window.addEventListener("scroll", positionPanel, true);

  clearBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    clearAllNotifications();
  });

  listEl.addEventListener("click", (e) => {
    const item = e.target.closest(".notif-item");
    if (!item) return;
    markNotificationRead(item.dataset.id);
  });

  document.addEventListener("click", (e) => {
    if (!panel.contains(e.target) && !bellBtn.contains(e.target)) {
      panel.classList.add("is-hidden");
      bellBtn.setAttribute("aria-expanded", "false");
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || panel.classList.contains("is-hidden")) return;
    panel.classList.add("is-hidden");
    bellBtn.setAttribute("aria-expanded", "false");
    bellBtn.focus();
  });

  renderNotifBell();
}

// -------------------------------------
// Challenges: filtering (view-only, never mutates state.challenges)
// -------------------------------------
function getFilteredChallenges() {
  const filtered = state.challenges
    .filter((c) => !c.isLockIn)
    .filter((c) => {
    const matchesSearch = c.title.toLowerCase().includes(searchQuery.toLowerCase());

    const matchesStatus =
      statusFilter === "archived"
        ? c.archived
        : statusFilter === "all"
        ? !c.archived
        : statusFilter === "active"
        ? !c.completed && !c.archived
        : statusFilter === "completed"
        ? c.completed && !c.archived
        : true;

    const matchesDue =
      dueFilter === "today"
        ? getChallengeScheduledDate(c) === getTodayDateString()
        : dueFilter === "week"
        ? isDateInCurrentWeek(getChallengeScheduledDate(c))
        : true;

    return matchesSearch && matchesStatus && matchesDue;
  });

  // Active challenges surface most-urgent (overdue, then due-today, then
  // soonest upcoming) first; other filters keep natural/creation order.
  if (statusFilter === "active" || statusFilter === "all") {
    const active = filtered.filter((c) => !c.completed);
    const rest = filtered.filter((c) => c.completed);
    return [...sortByUrgency(active), ...rest];
  }

  return filtered;
}

// -------------------------------------
// Toast notifications
// -------------------------------------
let toastTimeoutId = null;

function showToast(message, tone = "default", action = null, { allowDuringQuiet = false } = {}) {
  if (areQuestifyNotificationsMuted() && !allowDuringQuiet) return;

  const toastEl = document.getElementById("toast");
  if (!toastEl) return;

  toastEl.replaceChildren();
  const messageNode = document.createElement("span");
  messageNode.className = "toast__message";
  messageNode.textContent = message;
  toastEl.append(messageNode);
  toastEl.classList.toggle("is-actionable", Boolean(action?.label && action?.onClick));
  if (action?.label && action?.onClick) {
    const actionButton = document.createElement("button");
    actionButton.type = "button";
    actionButton.className = "toast__action";
    actionButton.textContent = action.label;
    actionButton.addEventListener("click", () => {
      if (toastTimeoutId) clearTimeout(toastTimeoutId);
      toastEl.classList.remove("is-visible", "is-actionable");
      delete toastEl.dataset.tone;
      toastEl.replaceChildren();
      action.onClick();
    });
    toastEl.append(actionButton);
  }
  toastEl.dataset.tone = tone;
  toastEl.classList.add("is-visible");

  if (toastTimeoutId) clearTimeout(toastTimeoutId);

  toastTimeoutId = setTimeout(() => {
    toastEl.classList.remove("is-visible", "is-actionable");
    delete toastEl.dataset.tone;
    toastEl.replaceChildren();
  }, CONFIG.TOAST_DURATION_MS);
}

function openPastHabitSettings() {
  navigateTo("settings");
  const setting = document.getElementById("allow-past-habit-edits-switch");
  setting?.scrollIntoView({ block: "center" });
  setting?.focus({ preventScroll: true });
}

let customTooltipTarget = null;
let customTooltipObserver = null;
let customTooltipDismissedTarget = null;

function moveTitleAttributesToTooltips(root) {
  const elements = [];
  if (root instanceof Element && root.hasAttribute("title")) elements.push(root);
  if (root.querySelectorAll) elements.push(...root.querySelectorAll("[title]"));

  elements.forEach((element) => {
    const label = element.getAttribute("title")?.trim();
    if (!label) return;
    element.dataset.tooltip = label;
    element.removeAttribute("title");
    if (!element.getAttribute("aria-label") &&
        !element.getAttribute("aria-labelledby") &&
        !element.textContent.trim() &&
        !element.querySelector("img[alt], [aria-label]")) {
      element.setAttribute("aria-label", label);
    }
  });
}

function hideCustomTooltip() {
  if (!customTooltipTarget) return;
  const ids = (customTooltipTarget.getAttribute("aria-describedby") || "")
    .split(/\s+/)
    .filter((id) => id && id !== "questify-custom-tooltip");
  if (customTooltipTarget.dataset.tooltipDescription === "true") {
    if (ids.length) customTooltipTarget.setAttribute("aria-describedby", ids.join(" "));
    else customTooltipTarget.removeAttribute("aria-describedby");
    delete customTooltipTarget.dataset.tooltipDescription;
  }
  customTooltipTarget = null;

  const tooltip = document.getElementById("questify-custom-tooltip");
  if (tooltip) {
    tooltip.classList.remove("is-visible");
    tooltip.setAttribute("aria-hidden", "true");
    tooltip.hidden = true;
  }
}

function positionCustomTooltip() {
  if (!customTooltipTarget) return;
  const tooltip = document.getElementById("questify-custom-tooltip");
  if (!tooltip) return;

  const targetRect = customTooltipTarget.getBoundingClientRect();
  const tooltipRect = tooltip.getBoundingClientRect();
  const margin = 12;
  const gap = 8;
  const top = targetRect.top >= tooltipRect.height + gap + margin
    ? targetRect.top - tooltipRect.height - gap
    : targetRect.bottom + gap;
  const left = Math.max(
    margin,
    Math.min(
      targetRect.left + (targetRect.width - tooltipRect.width) / 2,
      window.innerWidth - tooltipRect.width - margin
    )
  );

  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${Math.max(margin, Math.min(top, window.innerHeight - tooltipRect.height - margin))}px`;
}

function showCustomTooltip(target) {
  const navButton = target?.closest(".app-nav__btn");
  const expandedSidebar = document.body.classList.contains("nav-layout-sidebar") &&
    (!document.body.classList.contains("is-nav-collapsed") ||
      document.body.classList.contains("is-mobile-nav-open"));
  const expandedMoreMenu = target?.closest(".app-nav-more-menu") &&
    target.closest(".app-nav")?.classList.contains("is-more-open");
  if (navButton && (expandedSidebar || expandedMoreMenu)) {
    if (customTooltipTarget === navButton) hideCustomTooltip();
    return;
  }
  const label = target?.dataset.tooltip?.trim();
  if (!label) return;
  if (customTooltipTarget === target) {
    positionCustomTooltip();
    return;
  }
  hideCustomTooltip();

  const tooltip = document.getElementById("questify-custom-tooltip");
  if (!tooltip) return;
  customTooltipTarget = target;
  tooltip.textContent = label;
  tooltip.hidden = false;
  tooltip.setAttribute("aria-hidden", "false");

  const describedBy = new Set((target.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean));
  if (!describedBy.has(tooltip.id)) {
    describedBy.add(tooltip.id);
    target.dataset.tooltipDescription = "true";
    target.setAttribute("aria-describedby", [...describedBy].join(" "));
  }

  positionCustomTooltip();
  requestAnimationFrame(() => {
    if (customTooltipTarget !== target) return;
    positionCustomTooltip();
    tooltip.classList.add("is-visible");
  });
}

function initCustomTooltips() {
  const tooltip = document.createElement("div");
  tooltip.id = "questify-custom-tooltip";
  tooltip.className = "app-tooltip";
  tooltip.setAttribute("role", "tooltip");
  tooltip.setAttribute("aria-hidden", "true");
  tooltip.hidden = true;
  document.body.appendChild(tooltip);
  moveTitleAttributesToTooltips(document.body);

  document.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch" || !(event.target instanceof Element)) return;
    const target = event.target.closest("[data-tooltip]");
    if (target && target !== customTooltipDismissedTarget) showCustomTooltip(target);
  });
  document.addEventListener("pointerout", (event) => {
    if (!(event.target instanceof Element)) return;
    const target = event.target.closest("[data-tooltip]");
    if (target && target === customTooltipDismissedTarget) {
      hideCustomTooltip();
      return;
    }
    if (
      target &&
      target === customTooltipTarget &&
      !target.contains(event.relatedTarget) &&
      !target.matches(":focus-visible")
    ) {
      hideCustomTooltip();
    }
  });
  document.addEventListener("focusin", (event) => {
    if (!(event.target instanceof Element)) return;
    const target = event.target.closest("[data-tooltip]");
    if (target) showCustomTooltip(target);
  });
  document.addEventListener("focusout", (event) => {
    if (!(event.target instanceof Element)) return;
    const target = event.target.closest("[data-tooltip]");
    if (target && !target.contains(event.relatedTarget)) {
      if (target === customTooltipDismissedTarget) customTooltipDismissedTarget = null;
      hideCustomTooltip();
    }
  });
  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const target = event.target.closest("#sidebar-collapse-btn, .app-nav__btn");
    if (target) {
      customTooltipDismissedTarget = target;
      hideCustomTooltip();
    }
  });
  window.addEventListener("scroll", positionCustomTooltip, true);
  window.addEventListener("resize", positionCustomTooltip);

  customTooltipObserver = new MutationObserver((records) => {
    if (customTooltipTarget && !document.body.contains(customTooltipTarget)) {
      hideCustomTooltip();
    }
    records.forEach((record) => {
      if (record.type === "attributes") moveTitleAttributesToTooltips(record.target);
      record.addedNodes?.forEach((node) => {
        if (node instanceof Element) moveTitleAttributesToTooltips(node);
      });
    });
  });
  customTooltipObserver.observe(document.body, {
    attributes: true,
    attributeFilter: ["title"],
    childList: true,
    subtree: true,
  });
}

// -------------------------------------
// Habit Calendar: UI-only state (which month is being viewed)
// -------------------------------------
let calendarViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
let weekViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
let habitAnalyticsDate = new Date(`${getTodayDateString()}T00:00:00`);
let habitWeekViewDate = new Date(`${getTodayDateString()}T00:00:00`);

function formatLocalDateString(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function shiftDateByPeriod(date, period, offset) {
  const shifted = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  if (period === "year") {
    const targetYear = shifted.getFullYear() + offset;
    return new Date(targetYear, shifted.getMonth(), Math.min(shifted.getDate(), new Date(targetYear, shifted.getMonth() + 1, 0).getDate()));
  }
  if (period === "month") {
    const targetMonth = new Date(shifted.getFullYear(), shifted.getMonth() + offset, 1);
    return new Date(targetMonth.getFullYear(), targetMonth.getMonth(), Math.min(shifted.getDate(), new Date(targetMonth.getFullYear(), targetMonth.getMonth() + 1, 0).getDate()));
  }
  shifted.setDate(shifted.getDate() + offset * (period === "week" ? 7 : 1));
  return shifted;
}

// -------------------------------------
// Habit Calendar: data aggregation
// -------------------------------------

// Returns habit check-in activity keyed by date for a month.
function getCalendarActivityForMonth(year, month) {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const activityByDate = new Map();
  const activeHabits = getActiveHabits();
  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const completedHabits = getHabitCompletionsForDate(dateStr);
    activityByDate.set(dateStr, {
      count: completedHabits.length,
      habitCount: completedHabits.length,
      habitTotal: activeHabits.length,
    });
  }

  return activityByDate;
}

function getCalendarMonthSummary(year, month) {
  const activityByDate = getCalendarActivityForMonth(year, month);
  const monthStart = `${year}-${String(month + 1).padStart(2, "0")}-01`;
  const monthEnd = `${year}-${String(month + 1).padStart(2, "0")}-${String(new Date(year, month + 1, 0).getDate()).padStart(2, "0")}`;
  const completionRate = getFixedHabitPeriodCompletionRate(getActiveHabits(), monthStart, monthEnd);
  let daysWithActivity = 0;
  let currentRun = 0;
  let bestRun = 0;
  let bestDay = null;
  const trackedDates = [...activityByDate.keys()];

  trackedDates.forEach((dateStr) => {
    const activity = activityByDate.get(dateStr);

    if (activity.count > 0) {
      daysWithActivity += 1;
      currentRun += 1;
      bestRun = Math.max(bestRun, currentRun);
      if (!bestDay || activity.count > bestDay.count) {
        bestDay = { date: dateStr, count: activity.count };
      }
    } else {
      currentRun = 0;
    }
  });

  return {
    habitCheckIns: completionRate.completed,
    expectedCheckIns: completionRate.expected,
    completionPercent: completionRate.percent,
    totalDays: getTotalDaysInActivityPeriod("month", new Date(year, month, 1)),
    daysWithActivity,
    bestRun,
    bestDay,
  };
}

// Builds the full grid of calendar cells for a given month, including
// the leading/trailing days from adjacent months needed to fill full weeks.
function getCalendarGridData(year, month) {
  const firstOfMonth = new Date(year, month, 1);
  const leadingDayCount = (firstOfMonth.getDay() - getWeekStartDay() + 7) % 7;

  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const activityByDate = getCalendarActivityForMonth(year, month);
  const todayStr = getTodayDateString();

  const cells = [];

  // Leading days from the previous month (to fill the first week)
  const daysInPrevMonth = new Date(year, month, 0).getDate();
  for (let i = leadingDayCount - 1; i >= 0; i--) {
    const day = daysInPrevMonth - i;
    cells.push({ day, inMonth: false, dateStr: null, count: 0, isToday: false });
  }

  // Actual days of the month
  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const activity = activityByDate.get(dateStr);
    const habitStatus = dateStr > todayStr
      ? "upcoming"
      : activity.habitTotal === 0
      ? "empty"
      : activity.habitCount >= activity.habitTotal
      ? "complete"
      : activity.habitCount > 0
      ? "partial"
      : "missed";
    cells.push({
      day,
      inMonth: true,
      dateStr,
      count: activity.count,
      habitCount: activity.habitCount,
      habitTotal: activity.habitTotal,
      habitPercent: getPrecisePercentage(activity.habitCount, activity.habitTotal),
      isToday: dateStr === todayStr,
      isFuture: dateStr > todayStr,
      habitStatus,
    });
  }

  // Trailing days from the next month (to fill the last week)
  while (cells.length % 7 !== 0) {
    const day = cells.length - (leadingDayCount + daysInMonth) + 1;
    cells.push({ day, inMonth: false, dateStr: null, count: 0, isToday: false });
  }

  return cells;
}

// Converts a raw completion count into a 0-4 intensity bucket for coloring
function getIntensityLevel(count) {
  if (count <= 0) return 0;
  if (count === 1) return 1;
  if (count === 2) return 2;
  if (count === 3) return 3;
  return 4; // 4+
}

// -------------------------------------
// Daily goal progress counts each completed habit check-in, challenge, or Lock In once.
// -------------------------------------
function getTodayCompletedCount(s = state) {
  return getTodayCompletedChallengeCount(s) + getTodayCompletedHabitCount(s);
}

function getTodayCompletedChallengeCount(s = state) {
  const today = getTodayDateString();
  return getCompletedChallenges(s).filter(
    (challenge) => (challenge.dateCompleted || challenge.dateCreated).slice(0, 10) === today
  ).length;
}

function getTodayCompletedHabitCount(s = state) {
  return getHabitCompletionsForDate(getTodayDateString(), s, true).length;
}

function getDailyGoalProgress() {
  const completed = getTodayCompletedCount();
  const goal = Math.min(20, Math.max(
    1,
    Number(state.user.dailyGoal) || CONFIG.DEFAULT_DAILY_GOAL
  ));
  return { completed, goal, percent: getPrecisePercentage(completed, goal) };
}

function setDailyGoal(goal) {
  const parsed = parseInt(goal, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return;
  state.user.dailyGoal = Math.min(20, parsed);
  saveState();
}

// -------------------------------------
// Shared configured-week bounds, reused by weekly stats, category
// balance, and the Challenges "This Week" due filter.
// -------------------------------------
function getCurrentWeekBounds() {
  const now = new Date();
  const startOfWeek = new Date(now);
  startOfWeek.setDate(now.getDate() - getWeekOffset(now));
  startOfWeek.setHours(0, 0, 0, 0);
  const endOfWeek = new Date(startOfWeek);
  endOfWeek.setDate(startOfWeek.getDate() + 6);
  endOfWeek.setHours(23, 59, 59, 999);
  return { startOfWeek, endOfWeek };
}

function isDateInCurrentWeek(dateStr) {
  const { startOfWeek, endOfWeek } = getCurrentWeekBounds();
  const d = new Date(`${dateStr}T00:00:00`);
  return d >= startOfWeek && d <= endOfWeek;
}

// -------------------------------------
// Category balance: completions this week, grouped by category
// -------------------------------------
function getCategoryBalanceThisWeek() {
  const { startOfWeek, endOfWeek } = getCurrentWeekBounds();
  const thisWeekCompletions = getCompletedChallenges().filter((c) => {
    const referenceDate = c.dateCompleted || c.dateCreated;
    const d = new Date(referenceDate);
    return d >= startOfWeek && d <= endOfWeek;
  });
  const weekStart = `${startOfWeek.getFullYear()}-${String(startOfWeek.getMonth() + 1).padStart(2, "0")}-${String(startOfWeek.getDate()).padStart(2, "0")}`;
  const weekEnd = `${endOfWeek.getFullYear()}-${String(endOfWeek.getMonth() + 1).padStart(2, "0")}-${String(endOfWeek.getDate()).padStart(2, "0")}`;
  const habitCounts = new Map();
  (state.habits || []).forEach((habit) => {
    const checkIns = (habit.completedDates || []).filter((date) => date >= weekStart && date <= weekEnd).length;
    const category = habit.category || "general";
    habitCounts.set(category, (habitCounts.get(category) || 0) + checkIns);
  });

  return Object.keys(CATEGORY_CONFIG).map((categoryId) => ({
    id: categoryId,
    ...getCategoryConfig(categoryId),
    count:
      thisWeekCompletions.filter((c) => (c.category || "general") === categoryId).length +
      (habitCounts.get(categoryId) || 0),
  }));
}

// -------------------------------------
// Daily reminder: one system notification per day summarizing
// due-today/overdue challenges, if the user opted in and granted
// permission. Never fires more than once per calendar day.
// -------------------------------------
async function checkDailyReminder() {
  if (!state.preferences.remindersEnabled) return;
  if (areQuestifyNotificationsMuted()) return;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;

  const today = getTodayDateString();
  if (state.preferences.lastReminderDate === today) return;

  const overdueCount = getOverdueChallenges().length;
  const dueTodayCount = getDueTodayChallenges().length;
  const total = overdueCount + dueTodayCount;
  if (total === 0) return;

  const summary = [
    overdueCount ? `${overdueCount} overdue` : "",
    dueTodayCount ? `${dueTodayCount} due today` : "",
  ].filter(Boolean).join(" · ");
  const delivered = await showSystemNotification(
    "Questify · Your challenges",
    `You have ${summary}. Keep your streak going!`,
    "questify-daily-reminder"
  );
  if (!delivered) return;

  state.preferences.lastReminderDate = today;
  saveState();
}

async function enableReminders() {
  if (typeof Notification === "undefined") return false;

  let permission;
  try {
    permission = await Notification.requestPermission();
  } catch (error) {
    console.error("Could not request notification permission:", error);
    return false;
  }
  if (permission !== "granted") return false;

  state.preferences.remindersBackgroundEnabled = false;
  try {
    const registration = await navigator.serviceWorker?.ready;
    if (registration && "periodicSync" in registration) {
      await registration.periodicSync.register("questify-daily-reminder", {
        minInterval: 24 * 60 * 60 * 1000,
      });
      state.preferences.remindersBackgroundEnabled = true;
    }
  } catch (error) {
    console.warn("Background daily reminders are unavailable in this browser:", error);
  }
  state.preferences.remindersEnabled = true;
  saveState();
  void checkDailyReminder();
  return true;
}

async function disableReminders() {
  if (state.preferences.remindersBackgroundEnabled) {
    try {
      const registration = await navigator.serviceWorker?.ready;
      if (registration?.periodicSync) {
        await registration.periodicSync.unregister("questify-daily-reminder");
      }
    } catch (error) {
      console.error("Could not disable background daily reminders:", error);
      showToast("Questify couldn't turn off background reminders. Please try again.");
      return false;
    }
  }
  state.preferences.remindersEnabled = false;
  state.preferences.remindersBackgroundEnabled = false;
  saveState();
  return true;
}

// -------------------------------------
// Stats: data aggregation
// -------------------------------------
function getCurrentWeekCompletionCounts() {
  const days = getConfiguredWeekDates();
  const activeHabits = getActiveHabits();

  const counts = days.map((dateStr) => {
    const challengeCount = getCompletedChallenges().filter((c) => {
      const referenceDate = c.dateCompleted || c.dateCreated;
      return referenceDate.slice(0, 10) === dateStr;
    }).length;
    const habitCompletions = getHabitCompletionsForDate(dateStr).length;
    const rate = getFixedHabitPeriodCompletionRate(activeHabits, dateStr, dateStr);
    const count = challengeCount + habitCompletions;

    return {
      date: dateStr,
      count,
      habitCompletions,
      expectedCheckIns: rate.expected,
      habitPercent: rate.percent,
    };
  });

  return counts;
}

function getCurrentWeekActivitySummary() {
  const days = getCurrentWeekCompletionCounts();
  const habitCounts = days.map((day) => day.habitCompletions);
  const totalWins = days.reduce((total, day) => total + day.count, 0);
  const habitWins = habitCounts.reduce((total, count) => total + count, 0);
  const bestDay = days.reduce(
    (best, day) => day.count > (best?.count || 0) ? day : best,
    null
  );

  return {
    days,
    weekStart: days[0].date,
    weekEnd: days[days.length - 1].date,
    totalWins,
    habitWins,
    challengeWins: Math.max(0, totalWins - habitWins),
    activeDays: days.filter((day) => day.count > 0).length,
    bestDay: bestDay?.count ? bestDay : null,
  };
}

function renderMonthlyHabitGroup(title, description, habits) {
  const rows = habits.length
    ? habits.slice(0, 5).map((habit) => `
        <li>
          <span>${escapeHTML(habit.title)}</span>
          <strong>${formatPercentage(habit.percent)}% · ${habit.completed}/${habit.expected}</strong>
        </li>
      `).join("")
    : `<li class="profile-monthly-summary__empty">No habits in this range.</li>`;
  const remaining = Math.max(0, habits.length - 5);
  return `
    <section class="profile-monthly-summary__group">
      <div>
        <h4>${title}</h4>
        <p>${description}</p>
      </div>
      <ul>${rows}</ul>
      ${remaining ? `<small>and ${remaining} more</small>` : ""}
    </section>
  `;
}

function renderProfileMonthlySummary() {
  const summaries = Array.isArray(state.monthlySummaries)
    ? [...state.monthlySummaries].sort((a, b) => b.id.localeCompare(a.id))
    : [];
  const summary = summaries.find((item) => item.id === profileSummaryMonth) || summaries[0] || null;
  const notificationSupported = typeof Notification !== "undefined";
  const notificationPermission = notificationSupported ? Notification.permission : "unsupported";
  const notificationControl = notificationPermission === "default"
    ? `<button type="button" class="btn-secondary btn-sm" data-enable-monthly-notifications>Enable system alerts</button>`
    : notificationPermission === "granted"
    ? `<span class="profile-monthly-summary__notification-status">System alerts enabled</span>`
    : notificationPermission === "denied"
    ? `<span class="profile-monthly-summary__notification-status">Allow alerts in browser settings to receive system notifications.</span>`
    : `<span class="profile-monthly-summary__notification-status">System notifications aren’t supported in this browser.</span>`;

  if (!summary) {
    return `
      <section class="card profile-monthly-summary" aria-labelledby="profile-monthly-summary-title">
        <header class="profile-monthly-summary__header">
          <div>
            <p class="dashboard-section__eyebrow">YOUR PROGRESS, PRESERVED</p>
            <h3 id="profile-monthly-summary-title">Monthly summaries</h3>
          </div>
        </header>
        <p class="profile-monthly-summary__empty-state">Your first report will appear after a month with recorded activity is complete.</p>
        <div class="profile-monthly-summary__notification">${notificationControl}</div>
      </section>
    `;
  }

  const monthLabel = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" })
    .format(new Date(`${summary.startDate}T00:00:00`));
  const consistent = summary.habits.filter((habit) => habit.percent >= 80);
  const middle = summary.habits.filter((habit) => habit.percent >= 40 && habit.percent < 80);
  const needsImprovement = summary.habits.filter((habit) => habit.percent < 40);

  return `
    <section class="card profile-monthly-summary" aria-labelledby="profile-monthly-summary-title">
      <header class="profile-monthly-summary__header">
        <div>
          <p class="dashboard-section__eyebrow">YOUR PROGRESS, PRESERVED</p>
          <h3 id="profile-monthly-summary-title">Monthly summaries</h3>
        </div>
        <label class="profile-monthly-summary__month">
          <span class="sr-only">Past monthly report</span>
          <select id="profile-monthly-summary-month" class="date-input">
            ${summaries.map((item) => {
              const label = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" })
                .format(new Date(`${item.startDate}T00:00:00`));
              return `<option value="${escapeAttribute(item.id)}" ${item.id === summary.id ? "selected" : ""}>${escapeHTML(label)}</option>`;
            }).join("")}
          </select>
        </label>
      </header>
      <div class="profile-monthly-summary__notification">${notificationControl}</div>
      <div class="profile-monthly-summary__overview">
        <div class="profile-monthly-summary__rate">
          <strong>${formatPercentage(summary.habitPercent)}%</strong>
          <span>habit completion · ${summary.habitCheckins}/${summary.expectedHabitCheckins}</span>
          <div class="habit-progress-track" role="progressbar" aria-label="${escapeAttribute(monthLabel)} habit completion" aria-valuenow="${summary.habitPercent}" aria-valuemin="0" aria-valuemax="100">
            <span style="width:${summary.habitPercent}%"></span>
          </div>
        </div>
        <div class="profile-monthly-summary__metrics">
          <div><strong>${summary.totalWins}</strong><span>Total wins</span></div>
          <div><strong>${summary.challengeCount}</strong><span>Challenges</span></div>
          <div><strong>${summary.lockInCount}</strong><span>Lock Ins</span></div>
        </div>
      </div>
      <div class="profile-monthly-summary__groups">
        ${renderMonthlyHabitGroup("Most consistent", "80% or higher", consistent)}
        ${renderMonthlyHabitGroup("In the middle", "40% to 79%", middle)}
        ${renderMonthlyHabitGroup("Needs improvement", "Below 40%", needsImprovement)}
      </div>
    </section>
  `;
}

function renderProfileWeeklyActivity(summary) {
  const today = getTodayDateString();
  const startLabel = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
    .format(new Date(`${summary.weekStart}T00:00:00`));
  const endLabel = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
    .format(new Date(`${summary.weekEnd}T00:00:00`));
  return `
    ${summary.totalWins ? "" : `
      <div class="profile-weekly-activity__empty">
        <strong>Your week starts with one win.</strong>
        <p>Check in a habit or complete a challenge to see your progress take shape here.</p>
      </div>
    `}
    <ol class="profile-week-chart" aria-label="Daily habit completion for the week from ${escapeAttribute(startLabel)} to ${escapeAttribute(endLabel)}">
      ${summary.days.map((day) => {
        const date = new Date(`${day.date}T00:00:00`);
        const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(date);
        const dateLabel = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(date);
        const barHeight = day.habitPercent;
        const isToday = day.date === today;
        return `
          <li class="profile-week-chart__day ${isToday ? "is-today" : ""} ${day.habitCompletions ? "has-wins" : ""}" aria-label="${escapeAttribute(`${weekday}, ${dateLabel}: ${day.habitCompletions} of ${day.expectedCheckIns} habit check-ins, ${formatPercentage(day.habitPercent)}% complete`)}">
            <span class="profile-week-chart__value">${day.habitCompletions}/${day.expectedCheckIns}</span>
            <span class="profile-week-chart__track" aria-hidden="true"><span style="height:${barHeight}%"></span></span>
            <span class="profile-week-chart__weekday">${escapeHTML(weekday)}</span>
            <span class="profile-week-chart__date">${escapeHTML(dateLabel)}</span>
          </li>
        `;
      }).join("")}
    </ol>
  `;
}

// -------------------------------------
// Dashboard activity strip: a heatmap-style row of the configured calendar week,
// replacing the old bar chart. Uses the same intensity color language as
// the Habit Calendar's month grid, so the two views read consistently.
// -------------------------------------
function renderActivityStrip() {
  const today = getTodayDateString();
  const habits = getActiveHabits();
  const dates = getConfiguredWeekDates();
  const data = dates.map((date) => {
    const rate = getFixedHabitPeriodCompletionRate(habits, date, date);
    return {
      date,
      completed: rate.completed,
      expected: rate.expected,
      percent: rate.percent,
    };
  });

  const cells = data
    .map((point) => {
      const isToday = point.date === today;
      const isFuture = point.date > today;
      const dayDate = new Date(`${point.date}T00:00:00`);
      const dayLabel = CALENDAR_WEEKDAY_LABELS[dayDate.getDay()].slice(0, 2);
      const dateLabel = formatScheduledDateLabel(point.date);
      const activityLabel = `${point.completed} of ${point.expected} check-ins complete, ${formatPercentage(point.percent)}%`;

      return `
        <div class="habit-rhythm-day ${isToday ? "is-today" : ""} ${isFuture ? "is-upcoming" : ""}" role="img" aria-label="${escapeAttribute(`${dateLabel}: ${activityLabel}`)}">
          <span class="habit-rhythm-day__weekday">${dayLabel}</span>
          <div class="habit-rhythm-day__track" aria-hidden="true"><span style="height:${point.percent ?? 0}%"></span></div>
          <strong>${formatPercentage(point.percent)}%</strong>
          <span class="habit-rhythm-day__date">${dayDate.getDate()}</span>
        </div>
      `;
    })
    .join("");

  return `
    ${habits.length ? "" : `<p class="habit-rhythm-empty text-muted">Add a daily habit to see your consistency here.</p>`}
    <div class="habit-rhythm-strip" role="group" aria-label="Daily habit completion for the configured seven-day week">${cells}</div>
  `;
}

function getConfiguredWeekHabitSummary() {
  const habits = getActiveHabits();
  const currentDates = getConfiguredWeekDates();
  const previousDates = getConfiguredWeekDates(addDaysToDateString(getTodayDateString(), -7));
  const getActiveDayCount = (dates) => dates.filter((date) =>
    habits.some((habit) =>
      Array.isArray(habit.completedDates) &&
      habit.completedDates.includes(date)
    )
  ).length;
  const currentActiveDays = getActiveDayCount(currentDates);
  const previousActiveDays = getActiveDayCount(previousDates);
  const currentRate = getFixedHabitPeriodCompletionRate(habits, currentDates[0], currentDates[6]);
  const previousRate = getFixedHabitPeriodCompletionRate(habits, previousDates[0], previousDates[6]);
  return {
    current: {
      activeDays: currentActiveDays,
      completed: currentRate.completed,
      expected: currentRate.expected,
      percent: currentRate.expected ? currentRate.percent : 0,
    },
    previous: {
      activeDays: previousActiveDays,
      completed: previousRate.completed,
      expected: previousRate.expected,
      percent: previousRate.expected ? previousRate.percent : 0,
    },
    hasHabits: habits.length > 0,
  };
}

// -------------------------------------
// Dashboard: combined streak + daily goal card, one container in a row
// -------------------------------------
function renderTodaySummaryCard() {
  const progress = getDailyGoalProgress();
  const completedForGoal = Math.min(progress.completed, progress.goal);
  const remaining = Math.max(0, progress.goal - completedForGoal);
  const radius = 32;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - progress.percent / 100);

  return `
    <div class="dashboard-goal-summary">
      <div
        class="today-summary__ring-wrapper"
        role="progressbar"
        aria-labelledby="dashboard-goal-progress-label"
        aria-valuemin="0"
        aria-valuemax="${progress.goal}"
        aria-valuenow="${completedForGoal}"
        aria-valuetext="${completedForGoal} of ${progress.goal} daily goal actions"
      >
        <svg viewBox="0 0 80 80" class="today-summary__ring-svg" aria-hidden="true">
          <defs>
            <linearGradient id="daily-goal-ring-gradient" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stop-color="var(--color-primary)" />
              <stop offset="100%" stop-color="var(--color-primary-light)" />
            </linearGradient>
          </defs>
          <circle cx="40" cy="40" r="36" class="goal-ring-halo" />
          <circle cx="40" cy="40" r="${radius}" class="goal-ring-track" />
          <circle
            cx="40" cy="40" r="${radius}"
            class="goal-ring-fill"
            stroke-dasharray="${circumference}"
            stroke-dashoffset="${offset}"
          />
          <circle cx="40" cy="8" r="2.2" class="goal-ring-start" />
        </svg>
        <div class="goal-ring-label">
          <span class="today-summary__ring-value">${completedForGoal}/${progress.goal}</span>
        </div>
      </div>
      <div class="dashboard-goal-summary__copy">
        <span id="dashboard-goal-progress-label">Daily goal actions</span>
        <strong>
          ${remaining === 0
            ? "Daily goal complete"
            : progress.completed === 0
            ? "Start with one small win"
            : `${remaining} more ${remaining === 1 ? "action" : "actions"} to go`}
        </strong>
        <button type="button" class="dashboard-goal-summary__edit" data-open-daily-goal-settings aria-label="Edit daily goal in settings">
          Edit daily goal
        </button>
      </div>
    </div>
  `;
}

function renderDashboardHabitsCard() {
  const habits = getActiveHabits();
  const today = getTodayDateString();
  const completedIds = new Set(
    getHabitCompletionsForDate(today, state, true).map((habit) => habit.id)
  );
  const completedCount = habits.filter((habit) => completedIds.has(habit.id)).length;
  const percent = getPrecisePercentage(completedCount, habits.length);
  const pendingHabits = habits.filter((habit) => !completedIds.has(habit.id));
  const nextHabits = pendingHabits.slice(0, 4);
  const streak = getOverallHabitStreakStats(state, today).current;
  const streakValue = streak > 1 ? streak : streak === 1 ? "Started!" : "Start today";
  const streakLabel = streak > 1 ? "day streak" : streak === 1 ? "Keep it going!" : "Build your streak";
  const todayLabel = new Intl.DateTimeFormat(undefined, {
    weekday: "long",
    month: "short",
    day: "numeric",
  }).format(new Date(`${today}T00:00:00`));

  return `
    <section class="card dashboard-habits-card" aria-labelledby="dashboard-habits-title">
      <div class="dashboard-habits-card__header">
        <div>
          <p class="dashboard-section__eyebrow">Today · ${escapeHTML(todayLabel)}</p>
          <h3 id="dashboard-habits-title">Today's habits</h3>
          ${!habits.length
            ? `<p class="text-muted">Create a simple routine and track it here each day.</p>`
            : pendingHabits.length
            ? `<p class="text-muted">${pendingHabits.length} habit${pendingHabits.length === 1 ? "" : "s"} left for today.</p>`
            : ""}
        </div>
        ${habits.length ? `
          <div class="dashboard-habits-card__actions">
            <button type="button" class="btn-secondary btn-sm" data-navigate="habits">Manage</button>
          </div>
        ` : ""}
      </div>
      ${habits.length ? `
        <div class="dashboard-habits-card__stats" aria-label="Habit progress">
          <div><strong>${completedCount}<span>/${habits.length}</span></strong><span>habits done</span></div>
          <div><strong>${formatPercentage(percent)}%</strong><span>today</span></div>
          <div><strong>${streakValue}</strong><span>${streakLabel}</span></div>
        </div>
        <div class="dashboard-habits-card__meter" role="progressbar" aria-label="Today's habit completion" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">
          <span style="width:${percent}%"></span>
        </div>
        ${nextHabits.length ? `
          <div class="dashboard-habits-card__list-heading">
            <h4>Next up</h4>
            ${shouldShowFirstRunGuidance() ? `<span>Check in as you go</span>` : ""}
          </div>
          <div class="dashboard-habits-card__list" aria-label="Next habits to complete">
          ${nextHabits.map((habit) => {
            return `
              <div class="dashboard-habit-row">
                ${renderHabitCheckButton(habit, today)}
                <span class="dashboard-habit-row__copy">
                  <strong>${escapeHTML(formatHabitTitleForDisplay(habit.title))}</strong>
                  <span>${habit.description
                    ? escapeHTML(habit.description)
                    : renderHabitCategoryTag(habit.category)}</span>
                </span>
                <span class="dashboard-habit-row__reward">+${CONFIG.HABIT_XP_REWARDS[habit.difficulty] || CONFIG.HABIT_XP_REWARDS.medium} XP</span>
              </div>
            `;
          }).join("")}
          </div>
          ${pendingHabits.length > 3 ? `<p class="dashboard-habits-card__more text-muted">See all habits in Manage.</p>` : ""}
        ` : `<p class="dashboard-habits-card__complete" role="status">All done for today. Nice work keeping your routine.</p>`}
      ` : `
        <div class="dashboard-habits-card__empty">
          <div>
            <p><strong>Start with one small, repeatable habit.</strong></p>
            <p class="text-muted">Try stretching for five minutes, reading a page, or planning one task. Nothing is added until you choose it.</p>
            <div class="dashboard-habits-card__empty-actions">
              <button type="button" class="btn btn-sm" data-navigate="habits">Add your first habit</button>
              <button type="button" class="btn-secondary btn-sm" id="dashboard-starter-routines">Browse habit templates</button>
            </div>
          </div>
          ${renderFirstTimeWelcomeCard()}
        </div>
      `}
    </section>
  `;
}

// -------------------------------------
// Dashboard: Welcome card for first-time users
// -------------------------------------
function dismissFirstStepWelcome() {
  if (state.user.hasSeenFirstStepWelcome) return;
  state.user.hasSeenFirstStepWelcome = true;
  saveState();
}

function renderFirstTimeWelcomeCard() {
  if (!shouldShowFirstRunGuidance()) return "";

  return `
    <div class="dashboard-first-step" aria-labelledby="first-step-title">
      <div class="welcome-card__copy">
        <span class="welcome-card__eyebrow">YOUR FIRST SMALL WIN</span>
        <button type="button" class="welcome-card__dismiss" data-dismiss-first-step aria-label="Dismiss first-step suggestion">×</button>
        <h4 id="first-step-title">Want to start with a challenge?</h4>
        <p class="text-muted">Try one small five-minute step. You can also begin with a daily habit above.</p>
        <div class="welcome-card__suggestion">
          <span class="welcome-card__suggestion-icon" aria-hidden="true">${renderAppIcon("book")}</span>
          <span><strong>Read for 5 minutes</strong><small>Easy · Learning · +${getDifficultyConfig("easy").xpValue} XP</small></span>
        </div>
      </div>
      <div class="welcome-card__actions">
        <button class="btn btn-sm" id="first-challenge-btn">Add this challenge</button>
        <button class="btn-secondary btn-sm" id="custom-first-challenge-btn">Make my own</button>
      </div>
    </div>
  `;
}

// -------------------------------------
// Dashboard: "resume what you were doing" banner for an in-progress
// Lock In session - surfaces the most obvious next action rather than
// making the user go hunting for it on the Challenges page.
// -------------------------------------
function renderResumeLockInBanner() {
  const active = getActiveLockIn();
  if (!active) return "";

  const elapsedLabel = formatLockInDuration(getLockInElapsedSeconds(active));

  return `
    <div class="card resume-lockin-banner">
      <div class="resume-lockin-banner__icon">${renderAppIcon("lock")}</div>
      <div class="resume-lockin-banner__info">
        <div class="resume-lockin-banner__title">${escapeHTML(active.title)}</div>
        <div class="text-muted">${active.isPaused ? "Paused" : "In progress"} · ${elapsedLabel} logged</div>
      </div>
      <button class="btn btn-sm" id="dashboard-resume-lockin-btn">Resume</button>
    </div>
  `;
}

// -------------------------------------
// Daily Goal: progress ring render helper (inline SVG)
// -------------------------------------
function renderGoalRing() {
  const progress = getDailyGoalProgress();
  const radius = 40;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - progress.percent / 100);

  return `
    <div class="card goal-ring-card">
      <div class="goal-ring-wrapper">
        <svg viewBox="0 0 100 100" class="goal-ring-svg">
          <circle cx="50" cy="50" r="${radius}" class="goal-ring-track" />
          <circle
            cx="50" cy="50" r="${radius}"
            class="goal-ring-fill"
            stroke-dasharray="${circumference}"
            stroke-dashoffset="${offset}"
          />
        </svg>
        <div class="goal-ring-label">
          <span class="goal-ring-value">${progress.completed}</span>
          <span class="goal-ring-of text-muted">of ${progress.goal}</span>
        </div>
      </div>
      <div class="goal-ring-info">
        <h3 style="margin: 0 0 4px;">Daily Goal</h3>
        <p class="text-muted" style="margin: 0;">
          ${
            progress.percent >= 100
              ? "Goal reached. Nice work today."
              : `${progress.goal - progress.completed} more to hit today's goal.`
          }
        </p>
      </div>
    </div>
  `;
}

// -------------------------------------
// Category balance: mini-cards render helper
// -------------------------------------
function renderCategoryBalanceCards() {
  const balance = getCategoryBalanceThisWeek();
  const hasAny = balance.some((c) => c.count > 0);

  if (!hasAny) {
    return `<p class="text-muted">Check in a habit or complete a challenge to see this week's category balance.</p>`;
  }

  return `
    <div class="category-balance-grid">
      ${balance
        .map(
          (c) => `
            <div class="category-mini-card" role="group" aria-label="${c.count} completed activities in ${escapeAttribute(c.label)} this week">
              <div class="category-mini-card__icon">${renderAppIcon(c.icon)}</div>
              <div class="category-mini-card__count">${c.count}</div>
              <div class="category-mini-card__label text-muted">${c.label}</div>
            </div>
          `
        )
        .join("")}
    </div>
  `;
}

// -------------------------------------
// XP Bar: reusable render helper
// -------------------------------------
function renderXpBar() {
  const currentXp = state.user.xp;
  const currentLevel = state.user.level;
  const xpNeededForThisLevel = xpRequiredForLevel(currentLevel);
  const xpIntoLevel = xpIntoCurrentLevel(currentXp);
  const percent = Math.min(100, Math.max(0, (xpIntoLevel / xpNeededForThisLevel) * 100));

  return `
    <div class="xp-bar-wrapper">
      <div class="xp-bar-track">
        <div class="xp-bar-fill" style="width: ${percent}%;"></div>
      </div>
      <div class="xp-bar-label text-muted">
        <span>${xpIntoLevel} / ${xpNeededForThisLevel} XP</span>
        <span>${currentXp} total</span>
      </div>
    </div>
  `;
}

// -------------------------------------
// Weekly View: data aggregation
// -------------------------------------

// Builds 7 day objects for the configured week containing `refDate`.
// Each day includes challenges completed that day, plus - for today
// only - the still-active (incomplete) challenges, so today's column
// doubles as an actionable task list.
function getWeekGridData(refDate) {
  const start = new Date(refDate);
  start.setDate(refDate.getDate() - getWeekOffset(refDate));
  start.setHours(0, 0, 0, 0);

  const todayStr = getTodayDateString();
  const days = [];

  for (let i = 0; i < 7; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const isToday = dateStr === todayStr;

    const completedThatDay = getCompletedChallenges().filter((c) => {
      const referenceDate = c.dateCompleted || c.dateCreated;
      return referenceDate.slice(0, 10) === dateStr;
    });

    // A challenge is "active" on whichever day it's scheduled for -
    // not just today - so planning ahead (or catching up on a past
    // day) both work the same way. Any active chip is clickable.
    const activeThatDay = state.challenges.filter(
      (c) => !c.completed && getChallengeScheduledDate(c) === dateStr
    );
    const completedHabitsThatDay = getHabitCompletionsForDate(dateStr);
    const eligibleHabits = getActiveHabits();
    const challengeXp = completedThatDay.reduce((total, challenge) => total + (Number(challenge.xpValue) || 0), 0);

    days.push({
      dateStr,
      dayLabel: CALENDAR_WEEKDAY_LABELS[d.getDay()],
      dayNumber: d.getDate(),
      monthLabel: CALENDAR_MONTH_NAMES[d.getMonth()].slice(0, 3),
      isToday,
      isFuture: dateStr > todayStr,
      completed: completedThatDay,
      wins: completedThatDay.length + completedHabitsThatDay.length,
      active: activeThatDay,
      habits: completedHabitsThatDay,
      habitTotal: eligibleHabits.length,
      xp: getHabitXpForDate(dateStr) + challengeXp,
    });
  }

  return days;
}

// -------------------------------------
// Habit Calendar: render helpers
// -------------------------------------
const CALENDAR_MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const CALENDAR_WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function renderCalendarDayDetails(dateStr) {
  const date = new Date(`${dateStr}T00:00:00`);
  const label = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(date);
  const activeHabits = getActiveHabits();
  const eligibleHabits = activeHabits;
  const completedHabits = getHabitCompletionsForDate(dateStr, state, true)
    .filter((habit) => eligibleHabits.some((eligible) => eligible.id === habit.id));
  const completedIds = new Set(completedHabits.map((habit) => habit.id));
  const completedCount = activeHabits.filter((habit) => completedIds.has(habit.id)).length;
  const completionPercent = getPrecisePercentage(completedCount, activeHabits.length);
  const challenges = getDayDetail(dateStr);
  const challengeXp = challenges.completed.reduce((total, challenge) => total + challenge.xpValue, 0);
  const habitXp = getHabitXpForDate(dateStr);
  const bestStreak = getOverallHabitStreakStats(state, dateStr);
  const dayStats = [
    { value: `${completedCount}/${activeHabits.length}`, label: "habits" },
    { value: `${formatPercentage(completionPercent)}%`, label: "completion" },
    ...(calendarViewMode !== "month"
      ? [{ value: habitXp + challengeXp, label: "XP earned" }]
      : []),
    {
      value: bestStreak.current > 1 ? bestStreak.current : bestStreak.current === 1 ? "Started!" : "—",
      label: bestStreak.current > 1 ? "day streak" : bestStreak.current === 1 ? "streak started" : "streak",
    },
  ];
  const canCheckIn = dateStr <= getTodayDateString();
  const status = dateStr > getTodayDateString()
    ? "Upcoming day"
    : !activeHabits.length
    ? "No active habits"
    : completedCount === activeHabits.length
    ? "All habits complete"
    : completedCount > 0
    ? "Partially complete"
    : dateStr < getTodayDateString()
    ? "No habits completed"
    : "Habits still open";

  return `
    <section class="card calendar-day-details" aria-labelledby="calendar-day-title">
      <div class="calendar-day-details__header">
        <div>
          <p class="dashboard-section__eyebrow">DAILY REVIEW</p>
          <h3 id="calendar-day-title">${escapeHTML(label)}</h3>
          <p class="text-muted">${escapeHTML(status)}</p>
        </div>
        <div class="calendar-day-details__controls">
          ${calendarViewMode === "day" ? `
            <button type="button" class="calendar-nav-btn" data-calendar-day-offset="-1" aria-label="Previous day">‹</button>
            <button type="button" class="btn-secondary btn-sm" id="calendar-today-btn">Today</button>
            <button type="button" class="calendar-nav-btn" data-calendar-day-offset="1" aria-label="Next day">›</button>
          ` : ""}
          <button type="button" class="btn-secondary btn-sm" data-navigate="habits">${activeHabits.length ? "Manage habits" : "Add a habit"}</button>
        </div>
      </div>
      <div class="calendar-day-details__stats calendar-day-details__stats--${dayStats.length}">
        ${dayStats.map(({ value, label: statLabel }) => `
          <div><strong>${value}</strong><span>${statLabel}</span></div>
        `).join("")}
      </div>
      <div class="calendar-day-details__habits">
        <h4>Habits</h4>
        ${eligibleHabits.length ? eligibleHabits.map((habit) => `
          <div class="calendar-day-habit ${completedIds.has(habit.id) ? "is-complete" : ""}">
            ${!habit.archived && canCheckIn ? renderHabitCheckButton(habit, dateStr) : `<span class="calendar-day-habit__mark">${completedIds.has(habit.id) ? "✓" : "·"}</span>`}
            <span class="calendar-day-habit__info">
              <span class="calendar-day-habit__title">${escapeHTML(formatHabitTitleForDisplay(habit.title))}</span>
              ${habit.description ? `<small>${escapeHTML(habit.description)}</small>` : ""}
              ${renderHabitCategoryTag(habit.category)}
              <span class="difficulty-tag difficulty-${escapeHTML(habit.difficulty || "medium")}">${escapeHTML(getDifficultyConfig(habit.difficulty || "medium").label)}</span>
            </span>
            <strong>${completedIds.has(habit.id)
              ? `+${(state.habitXpLedger || []).find((entry) => entry.habitId === habit.id && entry.date === dateStr)?.amount || 0} XP`
              : `+${CONFIG.HABIT_XP_REWARDS[habit.difficulty] || CONFIG.HABIT_XP_REWARDS.medium} XP`}</strong>
          </div>
        `).join("") : `<p class="text-muted">No habits were set up by this date.</p>`}
      </div>
      ${calendarViewMode !== "month" && challenges.completed.length ? `
        <div class="calendar-day-details__challenges">
          <h4>Challenges completed (${challenges.completed.length})</h4>
          ${challenges.completed.map((challenge) => renderDayDetailRow(challenge, true)).join("")}
        </div>
      ` : ""}
      ${calendarViewMode !== "month" && challenges.active.length ? `
        <div class="calendar-day-details__challenges">
          <h4>Scheduled challenges (${challenges.active.length})</h4>
          ${challenges.active.map((challenge) => renderDayDetailRow(challenge, false)).join("")}
        </div>
      ` : ""}
    </section>
  `;
}

function renderCalendarGrid() {
  const year = calendarViewDate.getFullYear();
  const month = calendarViewDate.getMonth();
  const cells = getCalendarGridData(year, month);

  const weekStartDay = getWeekStartDay();
  const weekdayRow = Array.from({ length: 7 }, (_, index) =>
    CALENDAR_WEEKDAY_LABELS[(weekStartDay + index) % 7]
  ).map((label) => `<div class="calendar-weekday-label">${label}</div>`).join("");

  const dayCells = cells
    .map((cell) => {
      if (!cell.inMonth) {
        return `<div class="calendar-day is-outside-month" aria-hidden="true">${cell.day}</div>`;
      }
      const intensity = getIntensityLevel(cell.count);
      const classes = [
        "calendar-day",
        cell.isToday ? "is-today" : "",
        cell.isFuture ? "is-future" : "",
        cell.dateStr === calendarSelectedDate ? "is-selected" : "",
        cell.habitStatus ? `habit-status-${cell.habitStatus}` : "",
        intensity > 0 ? `intensity-${intensity}` : "",
      ]
        .filter(Boolean)
        .join(" ");

      const habitLabel = `${cell.habitCount} of ${cell.habitTotal} habits completed`;
      const completionLabel = `${formatPercentage(cell.habitPercent)}%`;
      const label = `${CALENDAR_MONTH_NAMES[month]} ${cell.day}, ${year}: ${habitLabel}, ${formatPercentage(cell.habitPercent)}% complete`;
      const title = `${habitLabel} · ${formatPercentage(cell.habitPercent)}% complete`;

      return `<button type="button" class="${classes}" data-calendar-date="${cell.dateStr}" aria-pressed="${cell.dateStr === calendarSelectedDate}" aria-label="${escapeHTML(label)}" title="${escapeHTML(title)}"><span class="calendar-day__number">${cell.day}</span><span class="calendar-day__completion">${completionLabel}</span><span class="calendar-day__summary">${cell.habitCount}/${cell.habitTotal} habits</span>${cell.count ? `<i aria-hidden="true"></i>` : ""}</button>`;
    })
    .join("");

  return `
    <div class="calendar-header calendar-month-toolbar">
      <div class="calendar-month-toolbar__title">
        <span>ACTIVITY CALENDAR</span>
        <h3 class="calendar-month-label">${CALENDAR_MONTH_NAMES[month]} ${year}</h3>
      </div>
      <div class="calendar-month-toolbar__controls">
        <div class="calendar-month-toolbar__arrows">
          <button class="calendar-nav-btn" id="calendar-prev-btn" aria-label="Previous month">‹</button>
          <button class="calendar-nav-btn" id="calendar-next-btn" aria-label="Next month">›</button>
        </div>
        <button class="btn-secondary btn-sm" type="button" id="calendar-today-btn">Today</button>
      </div>
    </div>
    <div class="calendar-weekday-row">${weekdayRow}</div>
    <div class="calendar-grid">${dayCells}</div>
    <div class="calendar-legend">
      <span><i class="calendar-legend-dot is-complete"></i> All habits</span>
      <span><i class="calendar-legend-dot is-partial"></i> Some habits</span>
      <span><i class="calendar-legend-dot is-missed"></i> No check-ins</span>
    </div>
  `;
}

function renderCalendarYear() {
  const year = calendarViewDate.getFullYear();
  const today = getTodayDateString();
  const monthSummaries = Array.from({ length: 12 }, (_, month) =>
    getCalendarMonthSummary(year, month)
  );
  const activeDays = monthSummaries.reduce((total, summary) =>
    total + summary.daysWithActivity, 0
  );
  const totalDays = getTotalDaysInActivityPeriod("year", new Date(year, 0, 1));
  const completedCheckIns = monthSummaries.reduce((total, summary) =>
    total + summary.habitCheckIns, 0
  );
  const expectedCheckIns = monthSummaries.reduce((total, summary) =>
    total + summary.expectedCheckIns, 0
  );
  const completionPercent = getPrecisePercentage(completedCheckIns, expectedCheckIns);
  const months = monthSummaries.map((summary, month) => {
    const monthStart = `${year}-${String(month + 1).padStart(2, "0")}-01`;
    const isFuture = monthStart > today;
    const isSelected = calendarViewDate.getMonth() === month &&
      calendarSelectedDate.slice(0, 4) === String(year);
    const ariaSummary = `${summary.habitCheckIns} of ${summary.expectedCheckIns} habit check-ins complete, ${formatPercentage(summary.completionPercent)}%`;
    return `
      <button type="button" class="calendar-year-month ${isSelected ? "is-selected" : ""} ${isFuture ? "is-future" : ""}" data-calendar-month="${year}-${String(month + 1).padStart(2, "0")}" aria-label="View ${CALENDAR_MONTH_NAMES[month]} ${year}, ${ariaSummary}">
        <span class="calendar-year-month__name">${CALENDAR_MONTH_NAMES[month]}</span>
        <strong>${formatPercentage(summary.completionPercent)}%</strong>
        <span class="calendar-year-month__activity">${summary.habitCheckIns}/${summary.expectedCheckIns} check-ins</span>
        <span class="calendar-year-month__track" aria-hidden="true"><span style="width:${summary.completionPercent}%"></span></span>
      </button>
    `;
  }).join("");

  return `
    <section class="card calendar-year-view" aria-label="Yearly habit overview">
      <div class="calendar-header">
        <button type="button" class="calendar-nav-btn" data-calendar-year-offset="-1" aria-label="Previous year">‹</button>
        <span class="calendar-month-label">${year}</span>
        <button type="button" class="calendar-nav-btn" data-calendar-year-offset="1" aria-label="Next year">›</button>
        <button type="button" class="btn-secondary btn-sm" id="calendar-today-btn">Today</button>
      </div>
      <div class="calendar-year-summary" aria-label="${year} habit completion summary">
        <div><strong>${formatPercentage(completionPercent)}%</strong><span>habit completion</span></div>
        <p>${completedCheckIns} of ${expectedCheckIns} possible check-ins · ${activeDays} of ${totalDays} calendar days active</p>
        <div class="calendar-year-summary__track" role="progressbar" aria-label="${year} habit completion" aria-valuetext="${formatPercentage(completionPercent)}%, ${completedCheckIns} of ${expectedCheckIns} possible check-ins" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${completionPercent}">
        <span style="width:${completionPercent}%"></span>
        </div>
          </div>
        </div>
      <div class="calendar-year-grid">${months}</div>
    </section>
  `;
}

function renderCalendarMonthInsights() {
  const year = calendarViewDate.getFullYear();
  const month = calendarViewDate.getMonth();
  const summary = getCalendarMonthSummary(year, month);
  const bestDayLabel = summary.bestDay
    ? new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
      .format(new Date(`${summary.bestDay.date}T00:00:00`))
    : "No activity yet";
  const bestRunStat = summary.bestRun > 1
    ? `<div class="calendar-month-insights__stat"><strong>${summary.bestRun} days</strong><span>best daily run</span></div>`
    : "";
  const longestRunSummary = summary.bestRun > 1
    ? ` Longest run: ${summary.bestRun} consecutive days.`
    : "";

  return `
    <section class="card calendar-month-insights" aria-label="${CALENDAR_MONTH_NAMES[month]} activity summary">
      <div class="calendar-month-insights__hero">
        <div class="calendar-month-insights__intro">
          <p class="dashboard-section__eyebrow">MONTH AT A GLANCE</p>
          <h3>${CALENDAR_MONTH_NAMES[month]} ${year}</h3>
          <p>Every calendar day counts, including days with no check-ins and future dates.</p>
        </div>
        <div class="calendar-month-insights__progress">
          <div class="calendar-month-insights__progress-heading">
            <div class="calendar-month-insights__rate">
              <strong>${formatPercentage(summary.completionPercent)}%</strong>
              <span>habit completion</span>
            </div>
            <span class="calendar-month-insights__days">${summary.habitCheckIns} / ${summary.expectedCheckIns} check-ins</span>
          </div>
          <div class="calendar-month-insights__track" role="progressbar" aria-label="${CALENDAR_MONTH_NAMES[month]} ${year} habit completion" aria-valuetext="${formatPercentage(summary.completionPercent)}%, ${summary.habitCheckIns} of ${summary.expectedCheckIns} possible check-ins" aria-valuenow="${summary.completionPercent}" aria-valuemin="0" aria-valuemax="100">
            <span style="width:${summary.completionPercent}%"></span>
          </div>
          <div class="calendar-month-insights__scale">
            <span>${summary.daysWithActivity} active days</span>
            <span>${summary.totalDays} calendar days</span>
          </div>
        </div>
      </div>
      <div class="calendar-month-insights__stats">
        <div class="calendar-month-insights__stat">
          <strong>${summary.habitCheckIns}</strong>
          <span>completed check-ins</span>
        </div>
        <div class="calendar-month-insights__stat">
          <strong>${summary.expectedCheckIns}</strong>
          <span>possible check-ins</span>
        </div>
        ${bestRunStat}
      </div>
      <p class="calendar-month-insights__best text-muted">
        ${summary.bestDay
          ? `Best day: <button type="button" class="calendar-best-day-link" data-calendar-best-day="${summary.bestDay.date}" aria-label="View ${escapeAttribute(bestDayLabel)}, the best activity day">${escapeHTML(bestDayLabel)}</button> · ${summary.bestDay.count} completed habit${summary.bestDay.count === 1 ? "" : "s"}.${longestRunSummary}`
          : "Check in to a habit to start building your monthly activity history."}
      </p>
    </section>
  `;
}

function openCalendarDay(dateStr) {
  const date = new Date(`${dateStr}T00:00:00`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) ||
      !Number.isFinite(date.getTime()) ||
      formatLocalDateString(date) !== dateStr) {
    console.error("Cannot open calendar day: invalid date.", dateStr);
    return;
  }
  calendarSelectedDate = dateStr;
  calendarViewDate = new Date(date.getTime());
  weekViewDate = new Date(date.getTime());
  calendarViewMode = "day";
  navigateTo("calendar");
}

// -------------------------------------
// Weekly View: render helpers
// -------------------------------------
function truncateText(str, maxLength) {
  if (str.length <= maxLength) return str;
  return str.slice(0, maxLength - 1) + "…";
}

function renderWeekDayCard(day) {
  const activeChips = day.active
    .map(
      (c) => `
        <div class="week-chip is-active" data-id="${c.id}" title="Tap to mark complete">
          ${escapeHTML(truncateText(c.title, 16))}
        </div>
      `
    )
    .join("");

  const completedChips = day.completed
    .map(
      (c) => `
        <div class="week-chip is-completed" title="${escapeHTML(c.title)}">
          ✓ ${escapeHTML(truncateText(c.title, 14))}
        </div>
      `
    )
    .join("");

  const isEmpty = day.active.length === 0 && day.completed.length === 0;

  return `
    <div class="week-day-card ${day.isToday ? "is-today" : ""} ${day.isFuture ? "is-future" : ""} ${day.dateStr === calendarSelectedDate ? "is-selected" : ""}" data-date="${day.dateStr}" role="button" tabindex="0" aria-pressed="${day.dateStr === calendarSelectedDate}" aria-label="${day.dayLabel}, ${day.monthLabel} ${day.dayNumber}: ${day.wins} total wins, including ${day.habits.length} habits and ${day.completed.length} challenges, ${day.xp} XP">
      <div class="week-day-header">
        <span class="week-day-label">${day.dayLabel}</span>
        <span class="week-day-number">${day.dayNumber}</span>
      </div>
      <div class="week-day-summary">
        <span>${day.habits.length}/${day.habitTotal} habits</span>
        <span>${day.wins} wins</span>
        <strong>${day.xp} XP</strong>
      </div>
      <div class="week-day-chips">
        ${day.habits.length ? `<span class="week-habit-count" aria-label="${day.habits.length} habits completed">${day.habits.length} habit${day.habits.length === 1 ? "" : "s"}</span>` : ""}
        ${activeChips}
        ${completedChips}
        ${isEmpty && day.habits.length === 0 ? `<div class="week-day-empty text-muted" aria-label="No wins">○</div>` : ""}
      </div>
    </div>
  `;
}

function renderWeeklyView() {
  const days = getWeekGridData(weekViewDate);
  const first = days[0];
  const last = days[6];

  return `
    <div class="card weekly-view-card">
      <div class="calendar-header">
        <button class="calendar-nav-btn" id="week-prev-btn" aria-label="Previous week">‹</button>
        <span class="calendar-month-label">${first.monthLabel} ${first.dayNumber} – ${last.monthLabel} ${last.dayNumber}</span>
        <button class="calendar-nav-btn" id="week-next-btn" aria-label="Next week">›</button>
        <button class="btn-secondary btn-sm" type="button" id="calendar-today-btn">Today</button>
      </div>
      <div class="week-grid" id="week-grid">
        ${days.map(renderWeekDayCard).join("")}
      </div>
      <p class="week-view-hint text-muted">Select a day to review its habits, XP, streak, and completed challenges.</p>
    </div>
  `;
}

// -------------------------------------
// Habit Calendar: "Today's Habits" - a bigger, always-visible daily
// breakdown sitting right under the weekly strip, so today's status is
// visible without needing to click into the day-detail modal.
// -------------------------------------
function renderHabitCheckButton(habit, dateStr) {
  const isComplete = Array.isArray(habit.completedDates) && habit.completedDates.includes(dateStr);
  const isFuture = dateStr > getTodayDateString();
  const createdDate = habit.createdDate || (habit.createdAt || "").slice(0, 10);
  const isBeforeHabitCreated = Boolean(createdDate && dateStr < createdDate);
  const isPastLocked = dateStr < getTodayDateString() && !state.preferences.allowPastHabitEdits;
  const isBeforeHabitCreatedLocked = isBeforeHabitCreated && !state.preferences.allowPastHabitEdits;
  const isUnavailable = isFuture || isPastLocked || isBeforeHabitCreatedLocked;
  const dateLabel = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" })
    .format(new Date(`${dateStr}T00:00:00`));
  const label = isUnavailable
    ? `Turn on Edit past habits in Settings to check ${escapeHTML(formatHabitTitleForDisplay(habit.title))} for ${dateLabel}`
    : `${isComplete ? "Uncheck" : "Complete"} ${escapeHTML(formatHabitTitleForDisplay(habit.title))} for ${dateLabel}`;

  return `
    <button
      type="button"
      class="habit-check ${isComplete ? "is-complete" : ""} ${isUnavailable && !isFuture ? "is-past-locked" : ""}"
      data-habit-toggle
      data-habit-id="${escapeHTML(habit.id)}"
      data-habit-date="${dateStr}"
      aria-pressed="${isComplete}"
      aria-label="${label}"
      ${!isFuture && isUnavailable ? `aria-disabled="true" title="Go to Settings to turn on Edit past habits"` : ""}
      ${isFuture ? "disabled" : ""}
    ><span aria-hidden="true">${isComplete ? "✓" : ""}</span></button>
  `;
}

// -------------------------------------
// Habit Calendar: selected-day summary
// -------------------------------------
// Gathers everything relevant to one specific date: challenges completed
// that day, plus anything still active/scheduled for that day.
function getDayDetail(dateStr) {
  const completed = getCompletedChallenges().filter(
    (c) => (c.dateCompleted || c.dateCreated).slice(0, 10) === dateStr
  );
  const active = state.challenges.filter(
    (c) => !c.completed && !c.archived && getChallengeScheduledDate(c) === dateStr
  );
  const habits = getHabitCompletionsForDate(dateStr, state, true);
  return { completed, active, habits };
}

function renderDayDetailRow(challenge, isCompleted) {
  const difficulty = challenge.difficulty || "easy";
  const category = getCategoryConfig(challenge.category || "general");

  return `
    <div class="day-detail-row">
      <span class="day-detail-row__title">${isCompleted ? "✓ " : ""}${escapeHTML(challenge.title)}</span>
      <div class="day-detail-row__tags">
        <span class="difficulty-tag difficulty-${difficulty}">${getDifficultyConfig(difficulty).label}</span>
        <span class="category-tag">${renderAppIcon(category.icon)} ${category.label}</span>
      </div>
      <span class="day-detail-row__xp">${isCompleted ? "+" : ""}${challenge.xpValue} XP</span>
    </div>
  `;
}

function renderDayDetailModal() {
  if (!dayDetailDate) return "";

  const { completed, active, habits } = getDayDetail(dayDetailDate);
  const habitXp = getHabitXpForDate(dayDetailDate);
  const challengeXp = completed.reduce((sum, c) => sum + c.xpValue, 0);
  const totalXp = challengeXp + habitXp;
  const d = new Date(`${dayDetailDate}T00:00:00`);
  const label = `${CALENDAR_MONTH_NAMES[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;

  return `
    <div class="modal-overlay" id="day-detail-overlay">
      <div class="modal-card card" id="day-detail-card" role="dialog" aria-modal="true" aria-label="${label} activity details">
        <div class="modal-header">
          <h3>${label}</h3>
          <button class="modal-close-btn" id="day-detail-close-btn" aria-label="Close">✕</button>
        </div>
        <p class="day-detail-total-xp text-muted">${totalXp} XP earned</p>
        ${
          completed.length === 0 && active.length === 0 && habits.length === 0
            ? `<p class="text-muted">No activity for this day.</p>`
            : `
              ${
                habits.length > 0
                  ? `
                    <div class="day-detail-section">
                      <h4>Habits completed (${habits.length}) · ${habitXp} XP</h4>
                      ${habits.map((habit) => {
                        const entry = (state.habitXpLedger || []).find((item) => item.habitId === habit.id && item.date === dayDetailDate);
                        return `
                          <div class="day-detail-row">
                            <span class="day-detail-row__title">✓ ${escapeHTML(formatHabitTitleForDisplay(habit.title))}</span>
                            <span class="day-detail-row__xp">${entry ? `+${entry.amount} XP` : "XP already awarded"}</span>
                          </div>
                        `;
                      }).join("")}
                    </div>
                  `
                  : ""
              }
              ${
                completed.length > 0
                  ? `
                    <div class="day-detail-section">
                      <h4>Challenges completed (${completed.length}) · ${challengeXp} XP</h4>
                      ${completed.map((c) => renderDayDetailRow(c, true)).join("")}
                    </div>
                  `
                  : ""
              }
              ${
                active.length > 0
                  ? `
                    <div class="day-detail-section">
                      <h4>Scheduled (${active.length})</h4>
                      ${active.map((c) => renderDayDetailRow(c, false)).join("")}
                    </div>
                  `
                  : ""
              }
            `
        }
      </div>
    </div>
  `;
}

const HABIT_TEMPLATES = [
  {
    id: "balanced-foundations",
    label: "The Complete Daily Discipline Routine",
    stage: "FULL ROUTINE",
    description: "A high-commitment routine covering rest, nutrition, faith, study, digital boundaries, movement, and reflection.",
    recommended: true,
    habits: [
      { title: "Sleep 7-8 Hours", description: "Aim for seven to eight hours of sleep and keep a consistent sleep routine.", category: "health", difficulty: "medium" },
      { title: "Eat healthy meals", description: "Choose nourishing, balanced meals that fit your needs.", category: "health", difficulty: "medium" },
      { title: "Recite Qur'an", description: "Set aside focused time for Qur'an recitation.", category: "personal", difficulty: "medium" },
      { title: "Study ≥ 3hrs", description: "Complete at least three focused hours of study, with breaks as needed.", category: "learning", difficulty: "hard" },
      { title: "Social media ≤ 120mins", description: "Keep non-essential social-media time within two hours using your device's screen-time report.", category: "general", difficulty: "hard" },
      { title: "Drink water regularly", description: "Use a hydration target appropriate for your body, activity, climate, and medical guidance; do not force a fixed amount.", category: "personal", difficulty: "easy" },
      { title: "No porn", description: "Avoid pornography for the day.", category: "general", difficulty: "hard" },
      { title: "Exercise 30 minutes", description: "Complete 30 minutes of exercise at a level appropriate for you.", category: "health", difficulty: "hard" },
      { title: "Self reflect", description: "Take a few minutes to reflect on your choices and progress today.", category: "personal", difficulty: "easy" },
      { title: "Plan tomorrow's task", description: "Write down the most important task to begin tomorrow.", category: "work", difficulty: "easy" },
    ],
  },
  {
    id: "low-friction-starter",
    label: "Low-Friction Starter Day",
    stage: "EASY START",
    description: "Five small actions to get a good day moving.",
    habits: [
      { title: "Drink water right after waking 🥤", description: "Have a glass of water when you start your day.", category: "health", difficulty: "easy" },
      { title: "Complete 1 important task ✅", description: "Choose one useful task and finish it before adding more.", category: "work", difficulty: "medium" },
      { title: "Read or watch educational content (20 mins) 📚", description: "Spend twenty minutes learning something you care about.", category: "learning", difficulty: "easy" },
      { title: "15-minute walk outside 🌤️", description: "Take an easy walk outdoors at a pace that suits you.", category: "health", difficulty: "easy" },
      { title: "Reflect on 1 win today ✍️", description: "Write down one thing that went well today.", category: "personal", difficulty: "easy" },
    ],
  },
  {
    id: "student-campus-balance",
    label: "The Student & Campus Balance",
    stage: "STUDENT LIFE",
    description: "A practical rhythm for classes, study, movement, and campus life.",
    habits: [
      { title: "Wake up before 7:00 AM ⏰", description: "Start the day before seven when your schedule allows.", category: "health", difficulty: "medium" },
      { title: "Attend all classes / lectures 🎓", description: "Show up for the classes on today's schedule.", category: "learning", difficulty: "medium" },
      { title: "Revise today's notes (1 hr) 📝", description: "Review today's lecture notes for one focused hour.", category: "learning", difficulty: "hard" },
      { title: "Walk 600+ steps 🚶", description: "Take a short walk between classes or during a break.", category: "health", difficulty: "easy" },
      { title: "No late-night scrolling 📵", description: "Put social apps away before your planned bedtime.", category: "general", difficulty: "medium" },
      { title: "Tidy desk & pack bag 🎒", description: "Set up your study space and pack what you need for tomorrow.", category: "work", difficulty: "easy" },
    ],
  },
  {
    id: "remote-worker-setup",
    label: "The 9-to-5 & Remote Worker Setup",
    stage: "WORKDAY",
    description: "Balance focused work with movement, meals, reading, and money habits.",
    habits: [
      { title: "Finish top 3 work priorities 🎯", description: "Complete the three most important outcomes for today.", category: "work", difficulty: "hard" },
      { title: "Zero phone during deep work 🔕", description: "Keep your phone out of reach during a focus block.", category: "work", difficulty: "medium" },
      { title: "Cook or eat homemade food 🍲", description: "Have a meal prepared at home today.", category: "health", difficulty: "medium" },
      { title: "Stretch or workout 20 mins 🧘", description: "Take twenty minutes for stretching or exercise.", category: "health", difficulty: "medium" },
      { title: "Read 15 pages 📖", description: "Read fifteen pages of a book or long-form material.", category: "learning", difficulty: "medium" },
      { title: "Track today's spending 💸", description: "Record the money you spent today.", category: "personal", difficulty: "easy" },
    ],
  },
  {
    id: "builder-hustler-routine",
    label: "The Builder & Hustler Routine",
    stage: "BUILD MODE",
    description: "Make progress on focused work, learning, health, and tomorrow's plan.",
    habits: [
      { title: "Deep work / coding (2 hrs) 💻", description: "Set aside two focused hours for building or coding.", category: "work", difficulty: "hard" },
      { title: "Push 1 project update 🚀", description: "Ship or share one concrete project update.", category: "work", difficulty: "medium" },
      { title: "Learn something new (30 mins) 🧠", description: "Spend thirty minutes learning a useful skill or concept.", category: "learning", difficulty: "medium" },
      { title: "Drink 3L water 💧", description: "Track your water through the day and adapt to your needs.", category: "health", difficulty: "hard" },
      { title: "Home workout / pushups 💪", description: "Complete a home workout or a set of pushups suited to you.", category: "health", difficulty: "medium" },
      { title: "No junk food or soda 🚫", description: "Choose meals and drinks without junk food or soda today.", category: "health", difficulty: "medium" },
      { title: "Write tomorrow's checklist 📋", description: "List the tasks you want to pick up tomorrow.", category: "work", difficulty: "easy" },
    ],
  },
  {
    id: "clean-reset-discipline",
    label: "The Clean Reset & Discipline Pack",
    stage: "RESET",
    description: "Reset your space, attention, and daily rhythm with six clear actions.",
    habits: [
      { title: "Sleep before 11:30 PM 😴", description: "Aim to be in bed before half past eleven.", category: "health", difficulty: "medium" },
      { title: "Morning walk 🚶", description: "Get outside for a walk early in the day.", category: "health", difficulty: "easy" },
      { title: "Clean room & make bed 🛏️", description: "Reset your room and make your bed.", category: "personal", difficulty: "easy" },
      { title: "Work / study 2 hrs uninterrupted ⏳", description: "Complete a two-hour block without switching tasks.", category: "work", difficulty: "hard" },
      { title: "Social media ≤ 60 mins 📱", description: "Keep today's social media use to an hour or less.", category: "general", difficulty: "medium" },
      { title: "Eat fruits or vegetables 🥗", description: "Include fruit or vegetables in a meal or snack.", category: "health", difficulty: "easy" },
    ],
  },
];

function getOrderedHabitTemplates() {
  return [...HABIT_TEMPLATES].sort((left, right) => {
    const priority = (template) => template.recommended
      ? 0
      : template.id === "low-friction-starter" ? 1 : 2;
    return priority(left) - priority(right);
  });
}

function getActiveHabitTemplateIds() {
  const activeHabits = getActiveHabits();
  const knownIds = new Set(HABIT_TEMPLATES.map((template) => template.id));
  const activeIds = new Set(activeHabits.flatMap((habit) =>
    Array.isArray(habit.templateIds) ? habit.templateIds.filter((id) => knownIds.has(id)) : []
  ));
  HABIT_TEMPLATES.forEach((template) => {
    const titles = new Set(template.habits.map((habit) => habit.title.trim().toLowerCase()));
    if ([...titles].every((title) =>
      activeHabits.some((habit) => habit.title.trim().toLowerCase() === title)
    )) {
      activeIds.add(template.id);
    }
  });
  return [...activeIds];
}

function getHabitTemplateMatchCount(template) {
  const activeHabits = getActiveHabits();
  const titleMatches = template.habits.filter((templateHabit) => {
    const title = templateHabit.title.trim().toLowerCase();
    return activeHabits.some((habit) => habit.title.trim().toLowerCase() === title);
  }).length;
  const linkedHabits = activeHabits.filter((habit) =>
    Array.isArray(habit.templateIds) && habit.templateIds.includes(template.id)
  ).length;
  return Math.max(titleMatches, Math.min(template.habits.length, linkedHabits));
}

function addHabitTemplateSource(habit, templateId) {
  const sources = Array.isArray(habit.templateIds) ? habit.templateIds : [];
  habit.templateIds = [...new Set([...sources, templateId])];
}

function applyHabitTemplate(template, mode = "merge") {
  const previousTemplateIds = mode === "replace"
    ? getActiveHabitTemplateIds().filter((id) => id !== template.id)
    : [];
  const previousTemplates = HABIT_TEMPLATES.filter((item) => previousTemplateIds.includes(item.id));

  previousTemplates.forEach((previousTemplate) => {
    const previousTitles = new Set(previousTemplate.habits.map((habit) =>
      habit.title.trim().toLowerCase()
    ));
    getActiveHabits().forEach((habit) => {
      if (previousTitles.has(habit.title.trim().toLowerCase())) {
        addHabitTemplateSource(habit, previousTemplate.id);
      }
    });
  });

  let addedCount = 0;
  const failures = [];
  template.habits.forEach((templateHabit) => {
    const title = templateHabit.title.trim().toLowerCase();
    const existing = state.habits.find((habit) => habit.title.trim().toLowerCase() === title);
    if (existing) {
      existing.archived = false;
      addHabitTemplateSource(existing, template.id);
      return;
    }
    const result = addHabit(
      templateHabit.title,
      templateHabit.description,
      templateHabit.difficulty,
      templateHabit.category,
      template.id
    );
    if (result.ok) addedCount += 1;
    else failures.push(result.error);
  });

  previousTemplateIds.forEach((id) => {
    state.habits.forEach((habit) => {
      if (!Array.isArray(habit.templateIds) || !habit.templateIds.includes(id)) return;
      habit.templateIds = habit.templateIds.filter((sourceId) => sourceId !== id);
      if (!habit.templateIds.length) habit.archived = true;
    });
  });

  saveState();
  return {
    addedCount,
    readyCount: getHabitTemplateMatchCount(template),
    failures,
    replaced: previousTemplateIds.length > 0,
  };
}

function renderHabitTemplatePreview(template) {
  const activeTemplateIds = getActiveHabitTemplateIds();
  const isActive = activeTemplateIds.includes(template.id);
  const readyCount = getHabitTemplateMatchCount(template);
  const isComplete = isActive && readyCount === template.habits.length;
  return `
    <button type="button" class="habit-template-back" data-template-back>
      <span aria-hidden="true">←</span> All routines
    </button>
    <div class="habit-template-preview__header">
      <div>
        ${template.recommended ? `<span class="habit-template-recommended">Recommended</span>` : ""}
        ${isActive ? `<span class="habit-template-active">On now</span>` : ""}
        <span class="habit-template-preview__stage">${escapeHTML(template.stage)}</span>
        <h3 id="habit-template-preview-title">${escapeHTML(template.label)}</h3>
        <p>${escapeHTML(template.description)}</p>
      </div>
      <span class="habit-template-preview__count">${template.habits.length}<small>habits</small></span>
    </div>
    ${isActive ? `<p class="habit-template-current" role="status">${isComplete
      ? "This routine is on. Your habits and progress are ready."
      : `${readyCount} of ${template.habits.length} habits are already active.`}</p>` : ""}
    <ul class="habit-template-preview__list" aria-label="${escapeAttribute(`${template.label} habits`)}">
      ${template.habits.map((habit, index) => `
        <li>
          <span class="habit-template-preview__number">${String(index + 1).padStart(2, "0")}</span>
          <strong>${escapeHTML(formatHabitTitleForDisplay(habit.title))}</strong>
        </li>
      `).join("")}
    </ul>
    <p class="habit-template-dialog__error" data-template-error role="alert" aria-live="polite"></p>
    <div class="habit-template-preview__actions">
      <button type="button" class="btn" data-add-habit-template="${escapeAttribute(template.id)}" ${isComplete ? "disabled" : ""}>
        ${isComplete ? "Routine is on" : isActive ? "Add missing habits" : "Add this routine"}
        ${isComplete ? "" : `<span aria-hidden="true">→</span>`}
      </button>
    </div>
  `;
}

function renderHabitTemplateConflict(template, currentTemplates) {
  const names = currentTemplates.map((item) => item.label).join(", ");
  return `
    <section class="habit-template-conflict" data-template-conflict="${escapeAttribute(template.id)}" role="alertdialog" aria-labelledby="habit-template-conflict-title" aria-describedby="habit-template-conflict-copy">
      <span class="habit-template-conflict__eyebrow">ROUTINE ALREADY ON</span>
      <h3 id="habit-template-conflict-title">Choose before adding another</h3>
      <p class="habit-template-conflict__current">${escapeHTML(names)}</p>
      <p id="habit-template-conflict-copy">Add <strong>${escapeHTML(template.label)}</strong> alongside it, or use only the new routine.</p>
      <p class="habit-template-dialog__error" data-template-error role="alert" aria-live="polite"></p>
      <div class="habit-template-conflict__actions">
        <button type="button" class="btn" data-template-merge>Merge routines</button>
        <button type="button" class="btn-secondary" data-template-replace>Use only this</button>
      </div>
      <p class="habit-template-conflict__hint">Merge keeps both. “Use only this” archives the current template habits and keeps their progress. Your custom habits stay untouched.</p>
      <button type="button" class="habit-template-conflict__cancel" data-template-cancel>Cancel</button>
    </section>
  `;
}

function renderHabitTemplateMobileCard(template, activeTemplateIds) {
  const isActive = activeTemplateIds.includes(template.id);
  const isComplete = isActive && getHabitTemplateMatchCount(template) === template.habits.length;
  return `
    <article class="habit-template-mobile-card" data-template-card="${escapeAttribute(template.id)}">
      <div class="habit-template-mobile-card__heading">
        <div class="habit-template-mobile-card__title">
          <h3>${escapeHTML(template.label)}</h3>
          <span>${escapeHTML(template.stage)} · ${template.habits.length} habits</span>
        </div>
        <div class="habit-template-choice__badges">
          ${template.id === "low-friction-starter" ? `<span class="habit-template-choice__badge">Easy start</span>` : ""}
          ${template.recommended ? `<span class="habit-template-choice__badge is-recommended">Recommended</span>` : ""}
          ${isActive ? `<span class="habit-template-choice__badge is-active">On now</span>` : ""}
        </div>
      </div>
      <p class="habit-template-mobile-card__description">${escapeHTML(template.description)}</p>
      <ul class="habit-template-mobile-card__habits" aria-label="${escapeAttribute(`${template.label} habits`)}">
        ${template.habits.map((habit, index) => `
          <li><span>${String(index + 1).padStart(2, "0")}</span><strong>${escapeHTML(formatHabitTitleForDisplay(habit.title))}</strong></li>
        `).join("")}
      </ul>
      <p class="habit-template-dialog__error" data-template-error role="alert" aria-live="polite"></p>
      <div class="habit-template-mobile-card__actions">
        <button type="button" class="btn" data-add-habit-template="${escapeAttribute(template.id)}" ${isComplete ? "disabled" : ""}>
          ${isComplete ? "Routine is on" : isActive ? "Add missing habits" : "Use this routine"}
        </button>
      </div>
      <div class="habit-template-mobile-card__conflict" data-template-conflict-slot="${escapeAttribute(template.id)}" hidden></div>
    </article>
  `;
}

function renderHabitTemplateDialog(selectedTemplateId = "balanced-foundations") {
  const orderedTemplates = getOrderedHabitTemplates();
  const selectedTemplate = orderedTemplates.find((template) => template.id === selectedTemplateId) || orderedTemplates[0];
  const activeTemplateIds = getActiveHabitTemplateIds();
  const activeTemplates = orderedTemplates.filter((template) => activeTemplateIds.includes(template.id));
  return `
    <dialog class="habit-template-dialog" id="habit-template-dialog" aria-labelledby="habit-template-dialog-title">
      <div class="habit-template-dialog__content">
        <header class="habit-template-dialog__header">
          <div>
            <p class="dashboard-section__eyebrow">HABIT TEMPLATES</p>
            <h2 id="habit-template-dialog-title">Choose a routine</h2>
            <p>Start small, preview the habits, and make the routine yours.</p>
            ${activeTemplates.length ? `
              <p class="habit-template-current-banner" role="status">
                <span>ON NOW</span>
                <strong>${activeTemplates.map((template) => escapeHTML(template.label)).join(", ")}</strong>
                <small>We’ll ask before adding another routine.</small>
              </p>
            ` : ""}
          </div>
          <button type="button" class="habit-template-dialog__close" data-close-habit-templates aria-label="Close habit templates" autofocus>×</button>
        </header>
        <div class="habit-template-dialog__body">
          <div class="habit-template-dialog__choices" role="group" aria-label="Choose a habit template">
            ${orderedTemplates.map((template) => `
              <button
                type="button"
                class="habit-template-choice ${template.id === selectedTemplate.id ? "is-selected" : ""}"
                data-template-choice="${escapeAttribute(template.id)}"
                aria-pressed="${template.id === selectedTemplate.id}"
              >
                <span class="habit-template-choice__topline">
                  <strong>${escapeHTML(template.label)}</strong>
                  <span class="habit-template-choice__badges">
                    ${template.id === "low-friction-starter" ? `<span class="habit-template-choice__badge">Easy start</span>` : ""}
                    ${template.recommended ? `<span class="habit-template-choice__badge is-recommended">Recommended</span>` : ""}
                    ${activeTemplateIds.includes(template.id) ? `<span class="habit-template-choice__badge is-active">On now</span>` : ""}
                  </span>
                </span>
                <span class="habit-template-choice__meta">${escapeHTML(template.stage)} · ${template.habits.length} habits</span>
                <span class="habit-template-choice__description">${escapeHTML(template.description)}</span>
              </button>
            `).join("")}
          </div>
          <section class="habit-template-preview" id="habit-template-preview" aria-live="polite">
            ${renderHabitTemplatePreview(selectedTemplate)}
          </section>
        </div>
        <div class="habit-template-mobile-list" aria-label="Habit templates">
          ${orderedTemplates.map((template) => renderHabitTemplateMobileCard(template, activeTemplateIds)).join("")}
        </div>
      </div>
    </dialog>
  `;
}

function getHabitAnalyticsPeriodLabel(period, date) {
  if (period === "year") return String(date.getFullYear());
  if (period === "month") {
    return new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(date);
  }
  if (period === "week") {
    const start = new Date(date);
    start.setDate(start.getDate() - getWeekOffset(start));
    const end = new Date(start);
    end.setDate(end.getDate() + 6);
    const includeYear = start.getFullYear() !== end.getFullYear() || end.getFullYear() !== new Date().getFullYear();
    const format = (value) => new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      ...(includeYear ? { year: "numeric" } : {}),
    }).format(value);
    return `${format(start)} – ${format(end)}`;
  }
  return new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" }).format(date);
}

function getHabitMonthWeeks(referenceDate, habits) {
  const year = referenceDate.getFullYear();
  const month = referenceDate.getMonth();
  const today = getTodayDateString();
  const monthStart = `${year}-${String(month + 1).padStart(2, "0")}-01`;
  const monthEnd = `${year}-${String(month + 1).padStart(2, "0")}-${String(new Date(year, month + 1, 0).getDate()).padStart(2, "0")}`;
  const firstWeekStart = addDaysToDateString(monthStart, -getWeekOffset(new Date(`${monthStart}T00:00:00`)));
  const weeks = [];

  for (let weekStart = firstWeekStart; weekStart <= monthEnd; weekStart = addDaysToDateString(weekStart, 7)) {
    const weekEnd = addDaysToDateString(weekStart, 6);
    const startDate = weekStart < monthStart ? monthStart : weekStart;
    const isFuture = startDate > today;
    const effectiveWeekEnd = weekEnd > monthEnd ? monthEnd : weekEnd;
    const rate = getFixedHabitPeriodCompletionRate(habits, startDate, effectiveWeekEnd);
    const startLabel = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
      .format(new Date(`${startDate}T00:00:00`));
    const endLabel = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
      .format(new Date(`${effectiveWeekEnd}T00:00:00`));
    weeks.push({
      weekStart,
      label: `${startLabel} – ${endLabel}`,
      percent: rate.percent,
      completed: rate.completed,
      expected: rate.expected,
      isFuture,
    });
  }
  return weeks;
}

function renderHabitTracker() {
  const habits = getActiveHabits();
  const archivedHabits = (state.habits || []).filter((habit) => habit.archived);
  const habitPendingDeletion = state.habits.find((habit) => habit.id === confirmingHabitDeleteId);
  const pendingCheckInCount = getHabitCheckInCount(habitPendingDeletion);
  const days = getWeekGridData(habitWeekViewDate);
  const today = getTodayDateString();
  const weekRate = getFixedHabitPeriodCompletionRate(habits, days[0].dateStr, days[days.length - 1].dateStr);
  const checkedThisWeek = weekRate.completed;
  const possibleCheckIns = weekRate.expected;
  const progress = weekRate.percent;
  const habitWeekLabel = getHabitAnalyticsPeriodLabel("week", habitWeekViewDate);
  const selectedHabitWeekStart = addDaysToDateString(
    formatLocalDateString(habitWeekViewDate),
    -getWeekOffset(habitWeekViewDate)
  );
  const currentHabitWeekStart = addDaysToDateString(
    getTodayDateString(),
    -getWeekOffset(new Date(`${getTodayDateString()}T00:00:00`))
  );
  const isCurrentHabitWeek = selectedHabitWeekStart === currentHabitWeekStart;
  const todayStr = getTodayDateString();
  const analytics = getHabitAnalytics(habitAnalyticsPeriod, habitAnalyticsDate);
  const analyticsRangeLabel = getHabitAnalyticsPeriodLabel(habitAnalyticsPeriod, habitAnalyticsDate);
  const currentStreakValue = analytics.currentStreak > 1
    ? analytics.currentStreak
    : analytics.currentStreak === 1 ? "Started!" : "Start today";
  const currentStreakLabel = analytics.currentStreak > 1
    ? "current day streak"
    : analytics.currentStreak === 1 ? "Keep it going!" : "Build your streak";
  const monthWeeks = habitAnalyticsPeriod === "month"
    ? getHabitMonthWeeks(habitAnalyticsDate, habits)
    : [];
  const selectedAnalyticsDate = formatLocalDateString(habitAnalyticsDate);
  const habitsForSelectedDay = habits;
  const difficultyOptions = (selected, name = "difficulty") => `
    <fieldset class="habit-choice-field">
      <legend>Effort</legend>
      <div class="habit-choice-grid habit-choice-grid--difficulty">
        ${Object.entries(CONFIG.HABIT_XP_REWARDS).map(([difficulty, reward]) => `
          <label class="habit-choice habit-choice--difficulty">
            <input type="radio" name="${name}" value="${difficulty}" ${selected === difficulty ? "checked" : ""} required>
            <span class="habit-choice__name">${difficulty[0].toUpperCase()}${difficulty.slice(1)}</span>
            <span class="habit-choice__detail">+${reward} XP</span>
          </label>
        `).join("")}
      </div>
    </fieldset>
  `;
  const categoryOptions = (selected = "general", name = "category") => `
    <fieldset class="habit-choice-field">
      <legend>Category</legend>
      <div class="habit-choice-grid habit-choice-grid--category">
        ${HABIT_CATEGORY_IDS.map((categoryId) => {
          const category = getCategoryConfig(categoryId);
          return `
            <label class="habit-choice habit-choice--category">
              <input type="radio" name="${name}" value="${categoryId}" ${getHabitCategoryId(selected) === categoryId ? "checked" : ""} required>
              <span class="habit-choice__icon" aria-hidden="true">${renderAppIcon(category.icon)}</span>
              <span class="habit-choice__name">${escapeHTML(category.label)}</span>
            </label>
          `;
        }).join("")}
      </div>
    </fieldset>
  `;
  const renderHabitManagerRow = (habit, isArchived = false, orderIndex = 0, itemCount = 0) => {
    const stats = getHabitCompletionRate([habit], habit.createdDate || (habit.createdAt || "").slice(0, 10), getTodayDateString());
    const streak = getHabitStreakStats(habit);
    const isEditing = editingHabitId === habit.id;
    const isCompleteToday = Array.isArray(habit.completedDates) && habit.completedDates.includes(todayStr);
    const difficulty = habit.difficulty || "medium";
    const streakLabel = streak.current > 1
      ? `${streak.current} day streak`
      : streak.current === 1 ? "Streak started" : "Start today";
    const bestStreakLabel = streak.longest > 1 ? ` · ${streak.longest} best` : "";
    const editButton = `<button type="button" class="btn-secondary btn-sm" data-habit-edit="${escapeHTML(habit.id)}">${isEditing ? "Close" : "Edit"}</button>`;
    const archiveButton = isArchived
      ? `<button type="button" class="btn-secondary btn-sm" data-habit-archive="${escapeHTML(habit.id)}" aria-label="Restore ${escapeHTML(formatHabitTitleForDisplay(habit.title))}">Restore</button>`
      : `<button type="button" class="btn-secondary btn-sm" data-habit-archive="${escapeHTML(habit.id)}" aria-label="Archive ${escapeHTML(formatHabitTitleForDisplay(habit.title))}">Archive</button>`;
    const deleteButton = `<button type="button" class="btn-danger btn-sm" data-habit-delete="${escapeHTML(habit.id)}">Delete</button>`;
    const orderButtons = !isArchived ? `
      <button type="button" class="btn-secondary btn-sm" data-habit-move="up" data-habit-id="${escapeAttribute(habit.id)}" aria-label="Move ${escapeAttribute(formatHabitTitleForDisplay(habit.title))} up" ${orderIndex === 0 ? "disabled" : ""}>Move up</button>
      <button type="button" class="btn-secondary btn-sm" data-habit-move="down" data-habit-id="${escapeAttribute(habit.id)}" aria-label="Move ${escapeAttribute(formatHabitTitleForDisplay(habit.title))} down" ${orderIndex === itemCount - 1 ? "disabled" : ""}>Move down</button>
    ` : "";
    return `
      <tr class="habit-manager-table__row ${isArchived ? "is-archived" : ""}" data-habit-card="${escapeHTML(habit.id)}">
        <td class="habit-manager-table__check" data-label="Today">
          <input type="checkbox" class="habit-manager-table__checkbox" data-habit-toggle data-habit-id="${escapeHTML(habit.id)}" data-habit-date="${todayStr}" aria-label="${isCompleteToday ? "Uncheck" : "Check off"} ${escapeHTML(formatHabitTitleForDisplay(habit.title))} for today" ${isCompleteToday ? "checked" : ""} ${isArchived ? "disabled" : ""}>
        </td>
        <td class="habit-manager-table__identity" data-label="Habit">
          <div class="habit-manager-identity">
            ${!isArchived ? `
              <span class="habit-order-tools">
                <button type="button" class="habit-order-handle" data-habit-drag-handle="${escapeAttribute(habit.id)}" aria-label="Drag to reorder ${escapeAttribute(formatHabitTitleForDisplay(habit.title))}" title="Drag to reorder"><span aria-hidden="true">⠿</span><small>Drag</small></button>
                <span>
                  <button type="button" class="habit-order-button" data-habit-move="up" data-habit-id="${escapeAttribute(habit.id)}" aria-label="Move ${escapeAttribute(formatHabitTitleForDisplay(habit.title))} up" title="Move up" ${orderIndex === 0 ? "disabled" : ""}>↑</button>
                  <button type="button" class="habit-order-button" data-habit-move="down" data-habit-id="${escapeAttribute(habit.id)}" aria-label="Move ${escapeAttribute(formatHabitTitleForDisplay(habit.title))} down" title="Move down" ${orderIndex === itemCount - 1 ? "disabled" : ""}>↓</button>
                </span>
              </span>
            ` : ""}
            <span class="habit-manager-identity__copy">
              <strong>${escapeHTML(formatHabitTitleForDisplay(habit.title))}</strong>
              ${habit.description ? `<small>${escapeHTML(habit.description)}</small>` : ""}
            </span>
          </div>
        </td>
        <td class="habit-manager-table__category" data-label="Category">${renderHabitCategoryTag(habit.category)}</td>
        <td class="habit-manager-table__difficulty" data-label="Difficulty">
          <span class="difficulty-tag difficulty-${escapeHTML(difficulty)}">${escapeHTML(getDifficultyConfig(difficulty).label)}</span>
          <small>+${CONFIG.HABIT_XP_REWARDS[difficulty] || CONFIG.HABIT_XP_REWARDS.medium} XP</small>
        </td>
        <td class="habit-manager-table__progress" data-label="Progress">
          <strong>${streakLabel}</strong>
          <small>${stats.completed}/${stats.expected} check-ins · ${formatPercentage(stats.percent)}%${bestStreakLabel}</small>
        </td>
        <td class="habit-manager-table__actions" data-label="Actions">
          <div class="habit-manager-actions-desktop">${editButton}${archiveButton}${deleteButton}</div>
          <details class="habit-manager-actions-mobile">
            <summary aria-label="Manage ${escapeAttribute(formatHabitTitleForDisplay(habit.title))}">Manage</summary>
            <div class="habit-manager-actions-mobile__menu">
              ${orderButtons}${editButton}${archiveButton}${deleteButton}
            </div>
          </details>
        </td>
      </tr>
      ${isEditing ? `
        <tr class="habit-manager-table__edit-row">
          <td colspan="6">
            <form class="habit-edit-form" data-habit-edit-form="${escapeHTML(habit.id)}">
              <label>Habit name<input name="title" value="${escapeHTML(formatHabitTitleForDisplay(habit.title))}" maxlength="50" required></label>
              <label>Description<input name="description" value="${escapeHTML(habit.description || "")}" maxlength="180" placeholder="What does this habit mean to you?"></label>
              ${difficultyOptions(difficulty)}
              ${categoryOptions(habit.category)}
              <p class="error-text" data-habit-edit-error></p>
              <button type="submit" class="btn btn-sm">Save changes</button>
            </form>
          </td>
        </tr>
      ` : ""}
    `;
  };
  const renderHabitManagerTable = (items, isArchived = false) => `
    <div class="habit-manager-table-scroll">
      <table class="habit-manager-table" aria-label="${isArchived ? "Archived habits" : "Active daily habits"}">
        <thead>
          <tr>
            <th scope="col">Today</th>
            <th scope="col">Habit</th>
            <th scope="col">Category</th>
            <th scope="col">Difficulty</th>
            <th scope="col">Progress</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>${items.map((habit, index) => renderHabitManagerRow(habit, isArchived, index, items.length)).join("")}</tbody>
      </table>
    </div>
  `;
  const analyticsTitle = {
    day: "Daily performance",
    week: "Weekly performance",
    month: "Monthly performance",
    year: "Yearly performance",
  }[habitAnalyticsPeriod];
  const analyticsActivityLabel = `${analytics.completed} of ${analytics.expected} check-ins complete`;
  const performancePoints = habitAnalyticsPeriod === "month"
    ? [
        ...Array.from({
          length: getWeekOffset(new Date(`${analytics.startDate}T00:00:00`)),
        }, () => null),
        ...analytics.dailyPoints,
      ]
    : analytics.dailyPoints;

  return `
    <section class="view-heading habit-tracker-heading">
      <div>
        <p class="dashboard-section__eyebrow">SMALL ACTIONS, STRONG ROUTINES</p>
        <h2>Habit tracker</h2>
      </div>
    </section>

    <section class="habit-overview-grid" aria-label="Habit progress">
      <div class="card habit-overview-card">
        <span class="habit-overview-card__icon" aria-hidden="true">${renderAppIcon("check")}</span>
        <div><strong>${analytics.totalCount}</strong><span>total habits · ${habits.length} active</span></div>
      </div>
      <div class="card habit-overview-card">
        <span class="habit-overview-card__icon" aria-hidden="true">${renderAppIcon("target")}</span>
        <div><strong>${analytics.completed}</strong><span>${habitAnalyticsPeriod === "day" ? "check-ins on selected day" : `check-ins this ${habitAnalyticsPeriod}`}</span></div>
      </div>
      <div class="card habit-overview-card">
        <span class="habit-overview-card__icon" aria-hidden="true">${renderAppIcon("clock")}</span>
        <div><strong>${currentStreakValue}</strong><span>${currentStreakLabel}</span></div>
      </div>
      ${analytics.bestStreak > 1 ? `<div class="card habit-overview-card">
        <span class="habit-overview-card__icon" aria-hidden="true">${renderAppIcon("award")}</span>
        <div><strong>${analytics.bestStreak}</strong><span>best day streak</span></div>
      </div>` : ""}
    </section>

    <details class="card habit-analytics-disclosure" ${getMobileDisclosureAttributes("habits-analytics")}>
      <summary class="mobile-disclosure-summary">
        <span><strong>Progress insights</strong><small>Charts, streaks, and consistency</small></span>
        <span class="mobile-disclosure-summary__value">${analytics.hasData ? `${formatPercentage(analytics.percent)}% · ${analyticsActivityLabel}` : "View performance"}</span>
      </summary>
    <section class="habit-analytics-card" aria-labelledby="habit-analytics-title">
      <div class="habit-analytics-heading">
        <div>
          <p class="dashboard-section__eyebrow">YOUR CONSISTENCY, MEASURED</p>
          <h3 id="habit-analytics-title">${analyticsTitle}</h3>
        </div>
        <div class="habit-analytics-controls">
          <div class="habit-analytics-period-nav" role="group" aria-label="${analyticsTitle} date navigation">
            <button type="button" data-habit-period-offset="-1" aria-label="Previous ${analyticsTitle.toLowerCase()}">‹</button>
            <strong aria-live="polite">${escapeHTML(analyticsRangeLabel)}</strong>
            <button type="button" data-habit-period-offset="1" aria-label="Next ${analyticsTitle.toLowerCase()}">›</button>
            <button type="button" class="habit-analytics-today" data-habit-period-today>Today</button>
          </div>
          <div class="habit-analytics-tabs" role="group" aria-label="Habit analytics period">
            ${[["day", "Daily"], ["week", "Weekly"], ["month", "Monthly"], ["year", "Year"]].map(([period, label]) => `
              <button type="button" data-habit-period="${period}" class="${habitAnalyticsPeriod === period ? "is-active" : ""}" aria-pressed="${habitAnalyticsPeriod === period}">${label}</button>
            `).join("")}
          </div>
        </div>
      </div>
      <div class="habit-analytics-summary">
        <div class="habit-analytics-summary__metric">
          <strong>${analytics.hasData ? `${formatPercentage(analytics.percent)}%` : "—"}</strong>
          <span>${analyticsActivityLabel}</span>
        </div>
        ${analytics.hasData ? `
          <div class="habit-progress-track" role="progressbar" aria-label="${analyticsTitle} habit completion: ${analytics.completed} of ${analytics.expected} possible check-ins" aria-valuenow="${analytics.percent}" aria-valuemin="0" aria-valuemax="100"><span style="width:${analytics.percent}%"></span></div>
        ` : ""}
        ${habitAnalyticsPeriod === "month" ? `
          <p>${analytics.bestPerformingDay ? `Best weekday: ${analytics.bestPerformingDay.label} (${formatPercentage(analytics.bestPerformingDay.percent)}%)` : "No check-ins recorded in this month."} · ${analytics.monthlyChange === null
            ? `Up from 0% last month · ${formatPercentage(analytics.percent)}% this month`
            : analytics.monthlyChange === 0
            ? "Holding steady vs last month"
            : `${formatPercentage(Math.abs(analytics.monthlyChange))}% ${analytics.monthlyChange > 0 ? "higher" : "lower"} vs last month`}</p>
        ` : habitAnalyticsPeriod === "day" && analytics.hasData ? `
          <p>${analytics.todayCompleted} complete · ${analytics.todayRemaining} remaining</p>
        ` : habitAnalyticsPeriod === "day" ? "" : habitAnalyticsPeriod === "year" ? `
          <p>Select a month to explore its weekly progress.</p>
        ` : `
          <p>Select a day to review its check-ins.</p>
        `}
      </div>
      ${habitAnalyticsPeriod === "year" ? `
        <div class="habit-year-grid" role="group" aria-label="Monthly habit completion rates for this year">
          ${analytics.yearlyMonths.map((month) => `
            <button type="button" class="habit-year-month ${month.isCurrent ? "is-current" : ""} ${month.isFuture ? "is-future" : ""}" data-habit-month="${escapeAttribute(month.dateKey)}" aria-label="View ${escapeAttribute(month.label)} ${habitAnalyticsDate.getFullYear()}, ${month.completed} of ${month.expected} check-ins complete, ${formatPercentage(month.percent)}%">
              <span>${escapeHTML(month.shortLabel)}</span>
              <strong>${formatPercentage(month.percent)}%</strong>
              <span class="habit-year-month__days">${month.completed}/${month.expected} check-ins</span>
              <span class="habit-year-month__track" aria-hidden="true"><span style="width:${month.percent}%"></span></span>
            </button>
          `).join("")}
        </div>
      ` : analytics.dailyPoints.length ? `
        <div class="habit-performance-days ${habitAnalyticsPeriod === "day" ? "is-day" : ""} ${habitAnalyticsPeriod === "month" ? "is-month" : "is-week"}" role="group" aria-label="${analyticsTitle}, shown by day">
          ${performancePoints.map((point) => point ? `
            ${habitAnalyticsPeriod === "week" ? `
              <button type="button" class="habit-performance-weekday" data-habit-date="${escapeAttribute(point.date)}" aria-label="View ${escapeAttribute(point.fullLabel)}: ${point.completed} of ${point.expected} check-ins, ${formatPercentage(point.percent)}% complete" title="${escapeAttribute(`${point.fullLabel}: ${point.completed}/${point.expected}, ${formatPercentage(point.percent)}%`)}">
                <span class="habit-performance-weekday__label">${escapeHTML(point.weekday.slice(0, 2).toUpperCase())}</span>
                <span class="habit-performance-weekday__tile ${point.isFuture ? "is-future" : ""} ${point.date === todayStr ? "is-today" : ""}">
                  <span class="habit-performance-weekday__fill" style="height:${point.percent}%"></span>
                </span>
                <strong class="habit-performance-weekday__percent">${formatPercentage(point.percent)}%</strong>
                <span class="habit-performance-weekday__date">${point.dayNumber}</span>
              </button>
            ` : `
              <button type="button" class="habit-performance-day ${point.isFuture ? "is-future" : ""} ${point.date === todayStr ? "is-today" : ""}" data-habit-date="${escapeAttribute(point.date)}" aria-label="View ${escapeAttribute(point.fullLabel)}: ${point.completed} of ${point.expected} check-ins, ${formatPercentage(point.percent)}% complete" title="${escapeAttribute(`${point.fullLabel}: ${point.completed}/${point.expected}, ${formatPercentage(point.percent)}%`)}">
                <span class="habit-performance-day__weekday">${point.weekday.slice(0, 1)}</span>
                <strong class="habit-performance-day__date">${point.dayNumber}</strong>
                <span class="habit-performance-day__percent">${formatPercentage(point.percent)}%</span>
                <span class="habit-performance-day__track" aria-hidden="true"><span style="width:${point.percent}%"></span></span>
              </button>
            `}
          ` : `<span class="habit-performance-day__spacer" aria-hidden="true"></span>`).join("")}
        </div>
      ` : `<p class="text-muted">Add an active habit to see performance here.</p>`}
      ${habitAnalyticsPeriod === "month" && analytics.activeCount ? `
        <div class="habit-month-weeks" role="group" aria-label="Weeks in ${escapeAttribute(analyticsRangeLabel)}">
          ${monthWeeks.map((week, index) => `
            <button type="button" class="habit-month-week ${week.isFuture ? "is-future" : ""}" data-habit-week-start="${escapeAttribute(week.weekStart)}" aria-label="View week ${index + 1}, ${escapeAttribute(week.label)}, ${week.completed} of ${week.expected} check-ins complete, ${formatPercentage(week.percent)}%">
              <span>Week ${index + 1}</span>
              <strong>${formatPercentage(week.percent)}%</strong>
              <small>${week.completed}/${week.expected} check-ins · ${escapeHTML(week.label)}</small>
            </button>
          `).join("")}
        </div>
      ` : ""}
      ${habitAnalyticsPeriod === "day" ? `
        <section class="habit-day-review" aria-labelledby="habit-day-review-title">
          <h4 id="habit-day-review-title">Habits · ${escapeHTML(analyticsRangeLabel)}</h4>
          ${habitsForSelectedDay.length ? `
            <div class="habit-day-review__list">
              ${habitsForSelectedDay.map((habit) => {
                const complete = Array.isArray(habit.completedDates) && habit.completedDates.includes(selectedAnalyticsDate);
                return `<div class="habit-day-review__item ${complete ? "is-complete" : ""}">${renderHabitCheckButton(habit, selectedAnalyticsDate)}<span>${escapeHTML(formatHabitTitleForDisplay(habit.title))}</span><strong>${complete ? "Done" : "Open"}</strong></div>`;
              }).join("")}
            </div>
          ` : `<p class="text-muted">No active habits were set up by this date.</p>`}
        </section>
      ` : ""}
      <div class="habit-analytics-lists">
        <div class="habit-analytics-lists__group">
          <h4>Most consistent</h4>
          ${analytics.consistentHabits.length ? analytics.consistentHabits.map(({ habit, percent, completed, expected }) => `<p><span>${escapeHTML(formatHabitTitleForDisplay(habit.title))}</span><strong>${completed}/${expected} · ${formatPercentage(percent)}%</strong></p>`).join("") : `<p class="text-muted">No check-ins yet.</p>`}
        </div>
        <div class="habit-analytics-lists__group">
          <h4>Focus next</h4>
          ${analytics.missedHabits.length ? analytics.missedHabits.slice(0, 4).map((habit) => `<p><span>${escapeHTML(formatHabitTitleForDisplay(habit.title))}</span><span class="habit-analytics-lists__prompt">Check in</span></p>`).join("") : `<p class="text-muted">No missed habits in this period.</p>`}
        </div>
      </div>
    </section>
    </details>

    <section class="card habit-manager-card" aria-labelledby="habit-manager-title">
      <div class="habit-card-heading">
        <div>
          <h3 id="habit-manager-title">Your daily habits</h3>
        </div>
        <div class="habit-card-heading__actions">
          <button type="button" class="btn habit-template-open" id="habit-template-open-btn">
            ${renderAppIcon("book")} Browse templates <span aria-hidden="true">→</span>
          </button>
          ${renderHabitTemplateDialog()}
        </div>
      </div>
      <form id="add-habit-form" class="add-habit-form" novalidate>
        <div class="add-habit-form__inputs">
          <label class="sr-only" for="add-habit-input">New daily habit</label>
          <input id="add-habit-input" name="title" type="text" maxlength="50" placeholder="e.g. Read for 10 minutes" autocomplete="off" required>
          <label class="sr-only" for="add-habit-description">Habit description</label>
          <input id="add-habit-description" name="description" type="text" maxlength="180" placeholder="Description (optional)">
        </div>
        ${difficultyOptions("medium")}
        ${categoryOptions()}
        <button class="btn" type="submit">Add habit</button>
      </form>
      <p class="error-text" id="add-habit-error" role="status"></p>
      <div class="habit-manager-list">
        ${habits.length ? renderHabitManagerTable(habits) : `<p class="habit-empty-note text-muted">Your list is empty. Add your first small daily habit above.</p>`}
      </div>
      ${archivedHabits.length ? `
        <details class="habit-archived">
          <summary>Archived habits (${archivedHabits.length})</summary>
          <div class="habit-manager-list">
            ${renderHabitManagerTable(archivedHabits, true)}
          </div>
        </details>
      ` : ""}
    </section>

    <details class="habit-week-disclosure" ${getMobileDisclosureAttributes("habits-week", true)}>
      <summary class="mobile-disclosure-summary">
        <span><strong>Weekly checklist</strong><small>Review every day in one view</small></span>
        <span class="mobile-disclosure-summary__value">${checkedThisWeek}/${possibleCheckIns} check-ins · ${formatPercentage(progress)}%</span>
      </summary>
    <section class="card habit-week-card" aria-labelledby="habit-week-title">
      <div class="calendar-header">
        <button class="calendar-nav-btn" id="habits-week-prev-btn" aria-label="Previous week">‹</button>
        <div>
          <h3 id="habit-week-title">${isCurrentHabitWeek ? "This week" : "Week overview"}</h3>
          <span class="calendar-month-label">${escapeHTML(habitWeekLabel)}</span>
        </div>
        <button class="calendar-nav-btn" id="habits-week-next-btn" aria-label="Next week">›</button>
      </div>
      <div class="habit-week-progress" aria-label="Weekly habit completion: ${checkedThisWeek} of ${possibleCheckIns} possible check-ins, ${formatPercentage(progress)}%">
        <div class="habit-week-progress__copy"><strong>${formatPercentage(progress)}%</strong><span class="text-muted">${checkedThisWeek} of ${possibleCheckIns} possible check-ins complete this week</span></div>
        <div class="habit-week-progress__track"><span style="width:${progress}%"></span></div>
      </div>
      ${habits.length ? `
        <p class="habit-week-scroll-hint text-muted">Swipe horizontally to see every day.</p>
        <div class="habit-week-scroll" role="region" aria-label="Weekly habit checklist. Scroll horizontally to see all seven days." tabindex="0">
          <table class="habit-week-table">
            <thead>
              <tr>
                <th scope="col" class="habit-week-table__habit-heading">Habit</th>
                ${days.map((day) => `
                  <th scope="col" class="${day.isToday ? "is-today" : "is-other-day"}">
                    <span>${day.dayLabel}</span><strong>${day.dayNumber}</strong>
                  </th>
                `).join("")}
              </tr>
            </thead>
            <tbody>
              ${habits.map((habit) => `
                <tr>
                  <th scope="row" class="habit-week-table__habit">
                    <span>${escapeHTML(formatHabitTitleForDisplay(habit.title))}</span>
                    ${renderHabitCategoryTag(habit.category)}
                  </th>
                  ${days.map((day) => `
                    <td class="${day.isToday ? "is-today" : "is-other-day"}">
                      <span class="habit-week-table__day-label">
                        <span>${day.dayLabel.slice(0, 2)}</span>
                        <strong>${day.dayNumber}</strong>
                      </span>
                      ${renderHabitCheckButton(habit, day.dateStr)}
                    </td>
                  `).join("")}
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      ` : `
        <div class="habit-week-empty">
          <span aria-hidden="true">${renderAppIcon("calendar")}</span>
          <strong>Your week starts with one habit</strong>
          <p class="text-muted">Add a habit above, then check in each day to see your progress take shape.</p>
        </div>
      `}
    </section>
    </details>
    ${confirmingHabitDeleteId ? `
      <div class="modal-overlay habit-delete-overlay">
        <section class="modal-card card" role="alertdialog" aria-modal="true" aria-labelledby="habit-delete-title">
          <h3 id="habit-delete-title">${pendingCheckInCount ? "Delete this checked habit?" : "Delete this habit?"}</h3>
          <p class="text-muted">${pendingCheckInCount
            ? `This habit has ${pendingCheckInCount} check-in${pendingCheckInCount === 1 ? "" : "s"}. Deleting it permanently removes its check-in history, but previously earned XP and levels will not be taken away.`
            : "This permanently removes the habit and its check-in history. Previously earned XP and levels will not be taken away."}</p>
          <div class="habit-delete-actions">
            <button type="button" class="btn-secondary" data-habit-delete-cancel>Keep habit</button>
            <button type="button" class="btn-danger" data-habit-delete-confirm>Delete habit</button>
          </div>
        </section>
      </div>
    ` : ""}
  `;
}

// -------------------------------------
// Lock In: panel render helper
// -------------------------------------
const LOCKIN_NOTE_COLORS = [
  { value: "#fff1a8", label: "Sunshine" },
  { value: "#ffd6dc", label: "Rose" },
  { value: "#cdeaff", label: "Sky" },
  { value: "#d7f4cb", label: "Mint" },
];

function getRandomLockInNoteColor() {
  return LOCKIN_NOTE_COLORS[Math.floor(Math.random() * LOCKIN_NOTE_COLORS.length)].value;
}

function getLockInNoteInk(color) {
  const channels = color.slice(1).match(/.{2}/g).map((channel) => parseInt(channel, 16) / 255);
  const luminance = channels
    .map((channel) => channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
    .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
  return luminance > 0.42 ? "#302817" : "#ffffff";
}

function renderLockInStickyNote() {
  const active = getActiveLockIn();
  if (!active) return "";
  const color = /^#[0-9a-f]{6}$/i.test(active.sessionNoteColor || "")
    ? active.sessionNoteColor
    : "#fff1a8";
  const savedNote = active.savedNoteId
    ? state.notes.find((note) => note.id === active.savedNoteId)
    : null;
  return `
    <section class="lockin-sticky-note" style="--lockin-note-color:${color};--lockin-note-ink:${getLockInNoteInk(color)}" aria-labelledby="lockin-note-title">
      <div class="lockin-sticky-note__top">
        <label id="lockin-note-title" for="lockin-note-input">Sticky note</label>
        <span id="lockin-note-saved" role="status">${savedNote ? "Saved to Sticky Notes" : "Session only"}</span>
        ${isSessionNoteWindow ? `
          <button type="button" class="btn-secondary btn-sm" id="lockin-session-note-pip-btn" aria-label="${isSessionNotePictureInPictureOpen() ? "Unpin session note" : "Pin session note above other windows"}">${isSessionNotePictureInPictureOpen() ? "Unpin note" : "Pin note"}</button>
          <button type="button" class="btn-secondary btn-sm" data-session-note-window-close aria-label="Close sticky note">×</button>
        ` : ""}
      </div>
      <textarea id="lockin-note-input" maxlength="500" rows="3" placeholder="Keep your next thought here…">${escapeHTML(active.sessionNote || "")}</textarea>
      <div class="lockin-sticky-note__tools">
        <div class="lockin-sticky-note__swatches" role="group" aria-label="Sticky note color">
          ${LOCKIN_NOTE_COLORS.map(({ value, label }) => `
            <button type="button" class="lockin-note-swatch ${color === value ? "is-selected" : ""}" data-lockin-note-color="${value}" aria-label="${label}" aria-pressed="${color === value}" style="--swatch-color:${value}"></button>
          `).join("")}
        </div>
        <label class="lockin-sticky-note__custom">Custom<input id="lockin-note-color" type="color" value="${color}" aria-label="Choose a custom sticky note color"></label>
      </div>
      <div class="lockin-note-actions">
        ${!isSessionNoteWindow
          ? `<button type="button" class="btn-secondary btn-sm" id="lockin-session-note-pip-btn" aria-label="${isSessionNotePictureInPictureOpen() ? "Unpin session note" : "Pin session note above other windows"}">${isSessionNotePictureInPictureOpen() ? "Unpin note" : "Pin note"}</button>`
          : ""}
        <button type="button" class="btn-secondary btn-sm" id="lockin-save-note-btn">${savedNote ? "Update Sticky Notes" : "Save to Sticky Notes"}</button>
      </div>
      ${!isSessionNoteWindow
        ? `<p class="lockin-note-hint text-muted">Pin the timer and note above other windows. Both can stay together in the same Picture-in-Picture window.</p>`
        : ""}
    </section>
  `;
}

function updateLockInNoteColor(color) {
  if (!/^#[0-9a-f]{6}$/i.test(color)) return;
  const active = getActiveLockIn();
  if (!active) return;
  active.sessionNoteColor = color;
  const note = document.querySelector(".lockin-sticky-note");
  if (note) {
    note.style.setProperty("--lockin-note-color", color);
    note.style.setProperty("--lockin-note-ink", getLockInNoteInk(color));
  }
  document.querySelectorAll("[data-lockin-note-color]").forEach((button) => {
    const selected = button.dataset.lockinNoteColor === color;
    button.classList.toggle("is-selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  const colorInput = document.getElementById("lockin-note-color");
  if (colorInput) colorInput.value = color;
  const savedLabel = document.getElementById("lockin-note-saved");
  if (savedLabel && active.savedNoteId) savedLabel.textContent = "Session changes not saved to Sticky Notes";
  saveState();
  syncSessionNotePictureInPicture();
}

function saveLockInNoteToLibrary() {
  const active = getActiveLockIn();
  if (!active) return;
  const content = (active.sessionNote || "").trim();
  if (!content) {
    showToast("Add a thought to the note before saving it.");
    return;
  }

  const existing = active.savedNoteId
    ? state.notes.find((note) => note.id === active.savedNoteId)
    : null;
  const now = new Date().toISOString();
  if (existing) {
    existing.title = active.title.slice(0, 80);
    existing.content = content.slice(0, 2000);
    existing.color = active.sessionNoteColor || "#fff1a8";
    existing.updatedAt = now;
  } else {
    const note = {
      id: generateId(),
      title: active.title.slice(0, 80),
      content: content.slice(0, 2000),
      color: active.sessionNoteColor || "#fff1a8",
      createdAt: now,
      updatedAt: now,
    };
    state.notes.unshift(note);
    active.savedNoteId = note.id;
  }
  const savedLabel = document.getElementById("lockin-note-saved");
  if (savedLabel) savedLabel.textContent = "Saved to Sticky Notes";
  const saveButton = document.getElementById("lockin-save-note-btn");
  if (saveButton) saveButton.textContent = "Update Sticky Notes";
  saveState();
  syncSessionNotePictureInPicture();
  if (isFloatingPopupWindow) renderFloatingPopupContents();
}

function supportsDocumentPictureInPicture() {
  return "documentPictureInPicture" in window &&
    typeof window.documentPictureInPicture?.requestWindow === "function";
}

function isMobileDevice() {
  return navigator.userAgentData?.mobile === true ||
    /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function showPictureInPictureDeviceMessage() {
  showToast("Floating pin windows aren't available on phones. Open Questify on a PC to pin the timer or note above other windows.");
}

function getFloatingPopupStorageKey(id) {
  return `${FLOATING_POPUP_KEY_PREFIX}${id}`;
}

function getFloatingPopupSessionKey(id) {
  return `${FLOATING_POPUP_KEY_PREFIX}${id}_session`;
}

function clearFloatingPopupSession(id) {
  try {
    sessionStorage.removeItem(getFloatingPopupSessionKey(id));
  } catch (error) {
    console.warn("Could not clear the floating popup reload state:", error);
  }
}

function getFloatingPopupIds() {
  try {
    const parsed = JSON.parse(localStorage.getItem(FLOATING_POPUP_INDEX_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : [];
  } catch (error) {
    console.error("Could not read floating popup index:", error);
    return [];
  }
}

function getFloatingPopupGroup(id) {
  if (!id) return null;
  try {
    const parsed = JSON.parse(localStorage.getItem(getFloatingPopupStorageKey(id)) || "null");
    if (!parsed || parsed.id !== id || !Array.isArray(parsed.items)) return null;
    const items = parsed.items.filter((item) =>
      item && ["timer", "session-note", "saved-note"].includes(item.kind) &&
      typeof item.id === "string"
    );
    if (!items.length) return null;
    return {
      ...parsed,
      items,
    };
  } catch (error) {
    console.error("Could not read floating popup:", error);
    return null;
  }
}

function getFloatingPopupGroups() {
  return getFloatingPopupIds()
    .map(getFloatingPopupGroup)
    .filter((group) => group?.items.length);
}

function saveFloatingPopupGroup(group) {
  try {
    localStorage.setItem(getFloatingPopupStorageKey(group.id), JSON.stringify({
      ...group,
      updatedAt: Date.now(),
    }));
    const ids = getFloatingPopupIds();
    if (!ids.includes(group.id)) {
      ids.push(group.id);
      localStorage.setItem(FLOATING_POPUP_INDEX_KEY, JSON.stringify(ids));
    }
    if (isFloatingPopupWindow && floatingPopupId === group.id) {
      sessionStorage.setItem(getFloatingPopupSessionKey(group.id), JSON.stringify(group));
    }
    updateLockInPictureInPictureButton();
    updateSessionNotePictureInPictureButton();
    updateSavedNotePictureInPictureButton();
    return true;
  } catch (error) {
    console.error("Could not save floating popup:", error);
    showToast("Questify couldn't save the floating popup.");
    return false;
  }
}

function deleteFloatingPopupGroup(id) {
  try {
    localStorage.removeItem(getFloatingPopupStorageKey(id));
    localStorage.setItem(
      FLOATING_POPUP_INDEX_KEY,
      JSON.stringify(getFloatingPopupIds().filter((groupId) => groupId !== id))
    );
    updateLockInPictureInPictureButton();
    updateSessionNotePictureInPictureButton();
    updateSavedNotePictureInPictureButton();
    return true;
  } catch (error) {
    console.error("Could not close floating popup state:", error);
    showToast("Questify couldn't update the floating popup list.");
    return false;
  }
}

function getFloatingPopupItemLabel(item) {
  if (item.kind === "timer") return "Lock In timer";
  if (item.kind === "session-note") return "Session note";
  return state.notes.find((note) => note.id === item.id)?.title || "Sticky note";
}

function getFloatingPopupLabel(group) {
  const labels = group.items.map(getFloatingPopupItemLabel);
  return labels.length > 1
    ? `${labels[0]} + ${labels.length - 1} more`
    : labels[0] || "Floating popup";
}

function isPictureInPictureItemPinned(item) {
  return pictureInPictureItems.some((pinnedItem) =>
    pinnedItem.kind === item.kind && pinnedItem.id === item.id
  );
}

function isSessionNotePictureInPictureOpen() {
  const active = getActiveLockIn();
  return Boolean(active && isPictureInPictureItemPinned({ kind: "session-note", id: active.id }));
}

function updateSessionNotePictureInPictureButton() {
  const button = document.getElementById("lockin-session-note-pip-btn");
  if (button) {
    const isPinned = isSessionNotePictureInPictureOpen();
    button.textContent = isPinned ? "Unpin note" : "Pin note";
    button.setAttribute("aria-label", isPinned ? "Unpin session note" : "Pin session note above other windows");
  }
}

function preparePictureInPictureWindow(pipWindow) {
  pipWindow.document.title = "Questify — Pinned tools";
  pipWindow.document.documentElement.dataset.theme = document.documentElement.dataset.theme;
  applyDisplayPreferences(pipWindow.document.documentElement);
  const styles = [...document.styleSheets].map((stylesheet) => {
    if (stylesheet.href && new URL(stylesheet.href, window.location.href).origin !== window.location.origin) {
      return "";
    }
    try {
      return [...stylesheet.cssRules].map((rule) => rule.cssText).join("\n");
    } catch (error) {
      console.warn("A stylesheet could not be copied into the floating window:", stylesheet.href || "inline stylesheet", error);
      return "";
    }
  }).filter(Boolean).join("\n");
  const fallbackStyles = `
    *{box-sizing:border-box}html,body{width:100%;height:100%;min-width:300px;min-height:320px;margin:0}
    body{overflow:auto;font:14px system-ui,sans-serif;color:#f5f7fb;background:#111827}
    button,input,textarea{font:inherit}button{cursor:pointer}
    .questify-pip-layout{display:grid;gap:8px;max-height:100dvh;overflow:auto;padding:8px}
    .lockin-pip,.note-pip{min-height:0;padding:8px;border-radius:12px}
    .lockin-pip{display:grid;gap:8px;background:#1f2937}
    .lockin-pip__header,.note-pip>header,.lockin-pip__actions{display:flex;align-items:center;justify-content:space-between;gap:8px}
    .lockin-pip__clock{position:relative;display:grid;width:160px;aspect-ratio:1;place-items:center;margin:auto}
    .lockin-pip__dial{width:100%;height:100%;transform:rotate(-90deg)}
    .lockin-pip__dial-track,.lockin-pip__dial-progress{fill:none;stroke-width:7}
    .lockin-pip__dial-track{stroke:#ffffff30}.lockin-pip__dial-progress{stroke:#7c6cff;stroke-linecap:round}
    .lockin-pip__clock-readout{position:absolute;display:grid;justify-items:center;gap:4px}
    .lockin-pip__clock-readout strong{font-size:1.5rem;font-variant-numeric:tabular-nums}
    .note-pip{display:grid;gap:8px;color:#302817;background:#fff1a8}
    .note-pip textarea{width:100%;min-height:72px;resize:vertical}
    .note-pip .sticky-note-card__content{width:100%;min-height:72px;max-height:35vh;overflow:auto;white-space:pre-wrap}
    .sticky-note-card__colors{display:flex;gap:8px}
    .lockin-note-swatch{width:22px;height:22px;border:0;border-radius:50%;background:var(--swatch-color)}
  `;
  const style = pipWindow.document.createElement("style");
  style.textContent = styles || fallbackStyles;
  pipWindow.document.head.append(style);
  pipWindow.document.body.classList.add("lockin-pip-host", "questify-pip-host");
  pipWindow.document.body.classList.toggle("is-floating-transparent", state.preferences.floatingWindowsTransparent);
  pipWindow.document.body.innerHTML = "";
}

function renderPictureInPictureContent() {
  const pipWindow = lockInPictureInPictureWindow;
  if (!pipWindow || pipWindow.closed) return;
  const active = getActiveLockIn();
  const pinnedTimer = pictureInPictureItems.find((item) => item.kind === "timer");
  const activeTimer = active?.id === pinnedTimer?.id ? active : null;
  const finishedTimer = pinnedTimer && !activeTimer
    ? state.challenges.find((challenge) =>
        challenge.id === pinnedTimer.id && challenge.isLockIn && challenge.completed
      )
    : null;
  const timerSession = activeTimer || finishedTimer;
  const validItems = pictureInPictureItems.filter((item) =>
    item.kind === "timer"
      ? timerSession?.id === item.id
      : item.kind === "session-note"
        ? active?.id === item.id
        : state.notes.some((note) => note.id === item.id)
  );
  if (validItems.length !== pictureInPictureItems.length) {
    pictureInPictureItems = validItems;
    updatePictureInPicturePinButtons();
  }
  const hasTimer = Boolean(timerSession);
  const noteItems = pictureInPictureItems.filter((item) => item.kind !== "timer");
  const timerMarkup = activeTimer && activeTimer.isOnBreak ? `
    <section class="lockin-pip lockin-pip--break" aria-label="Lock In break timer">
      <header class="lockin-pip__header"><strong id="lockin-pip-title">${escapeHTML(activeTimer.title)} · Break</strong><button type="button" class="btn-secondary btn-sm" data-pip-unpin="timer">Unpin timer</button></header>
      ${renderLockInPipDial("Break")}
      <div class="lockin-pip__actions">
        <button type="button" class="btn-secondary btn-sm" data-pip-pause>${activeTimer.isPaused ? "Resume break" : "Pause break"}</button>
        <button type="button" class="btn btn-sm" data-pip-break-end="${escapeAttribute(activeTimer.id)}">End break &amp; resume focus</button>
      </div>
    </section>
  ` : activeTimer && getLockInElapsedSeconds(activeTimer) >= activeTimer.targetMinutes * 60 ? `
    <section class="lockin-pip lockin-pip--finished" aria-label="Lock In focus block complete">
      <div class="lockin-pip__completion-summary">
        <span class="lockin-pip__completion-mark" aria-hidden="true">✓</span>
        <div>
        <p class="dashboard-section__eyebrow">FOCUS BLOCK COMPLETE</p>
        <h2>${escapeHTML(activeTimer.title)}</h2>
        <p>Your focus block is complete. Continue or finish when you're ready.</p>
        </div>
      </div>
      <div class="lockin-pip__actions">
        <button type="button" class="btn btn-sm lockin-pip__action--primary" data-pip-add-time>Continue for 10 min</button>
        <button type="button" class="btn-secondary btn-sm" data-pip-complete-close="${escapeAttribute(activeTimer.id)}">Finish session</button>
        <button type="button" class="btn-secondary btn-sm lockin-pip__action--wide" data-pip-new-timer="${escapeAttribute(activeTimer.id)}">Start a new session</button>
      </div>
    </section>
  ` : activeTimer ? `
    <section class="lockin-pip" aria-label="Lock In timer">
      <header class="lockin-pip__header"><strong id="lockin-pip-title">${escapeHTML(activeTimer.title)}</strong><button type="button" class="btn-secondary btn-sm" data-pip-unpin="timer">Unpin timer</button></header>
      ${renderLockInPipDial("Focus")}
      <div class="lockin-pip__actions">
        <button type="button" class="btn-secondary btn-sm" data-pip-pause>${activeTimer.isPaused ? "Resume" : "Pause"}</button>
        <button type="button" class="btn-secondary btn-sm" data-pip-break-start="${escapeAttribute(activeTimer.id)}">Take 5-minute break</button>
        <button type="button" class="btn-secondary btn-sm" data-pip-add-time>+10 min</button>
        <button type="button" class="btn-secondary btn-sm" data-pip-finish="${escapeAttribute(activeTimer.id)}">Finish</button>
      </div>
    </section>
  ` : finishedTimer ? `
    <section class="lockin-pip lockin-pip--finished" aria-label="Lock In timer finished">
      <div>
        <p class="dashboard-section__eyebrow">FOCUS BLOCK COMPLETE</p>
        <h2>${escapeHTML(finishedTimer.title)}</h2>
        <p>${finishedTimer.xpValue} XP earned</p>
      </div>
      <div class="lockin-pip__actions">
        <button type="button" class="btn-secondary btn-sm" data-pip-finished-close="${escapeAttribute(finishedTimer.id)}">Close timer</button>
        <button type="button" class="btn btn-sm" data-pip-new-timer="${escapeAttribute(finishedTimer.id)}">Start new timer</button>
      </div>
    </section>
  ` : "";
  const noteMarkup = noteItems.map((item) => {
    if (item.kind === "session-note" && active) {
      const color = /^#[0-9a-f]{6}$/i.test(active.sessionNoteColor || "") ? active.sessionNoteColor : "#fff1a8";
      return `
      <section class="note-pip session-note-pip" style="--lockin-note-color:${color};--lockin-note-ink:${getLockInNoteInk(color)}" aria-label="Lock In note">
        <header><strong>Session note</strong><button type="button" class="btn-secondary btn-sm" data-pip-unpin="session-note" data-pip-item-id="${escapeAttribute(item.id)}">Unpin note</button></header>
        <label class="sr-only" for="session-note-pip-content-${escapeAttribute(item.id)}">Focus note</label>
        <textarea id="session-note-pip-content-${escapeAttribute(item.id)}" data-pip-session-note="${escapeAttribute(item.id)}" maxlength="500" placeholder="Add a thought…">${escapeHTML(active.sessionNote || "")}</textarea>
        <details class="sticky-note-card__more">
          <summary aria-label="More note options" title="More note options"><span aria-hidden="true">•••</span></summary>
          <div class="sticky-note-card__menu">
            <div class="sticky-note-card__colors" role="group" aria-label="Note color">
              ${LOCKIN_NOTE_COLORS.map(({ value, label }) => `
                <button type="button" class="lockin-note-swatch ${color === value ? "is-selected" : ""}" data-pip-note-color="${value}" data-pip-session-color="${escapeAttribute(item.id)}" aria-label="${label}" aria-pressed="${color === value}" style="--swatch-color:${value}"></button>
              `).join("")}
              <label class="lockin-sticky-note__custom">Custom<input type="color" value="${color}" data-pip-session-custom="${escapeAttribute(item.id)}" aria-label="Choose a custom session note color"></label>
            </div>
          </div>
        </details>
      </section>
    `;
    }
    const note = state.notes.find((savedNote) => savedNote.id === item.id);
    if (!note) return "";
    const color = /^#[0-9a-f]{6}$/i.test(note.color || "") ? note.color : "#fff1a8";
    return `
      <section class="note-pip saved-note-pip" data-pip-saved-note="${escapeAttribute(note.id)}" style="--lockin-note-color:${color};--lockin-note-ink:${getLockInNoteInk(color)}" aria-label="Sticky note">
        <header><input id="saved-note-pip-title-${escapeAttribute(note.id)}" data-pip-saved-title="${escapeAttribute(note.id)}" data-note-title="${escapeAttribute(note.id)}" type="text" maxlength="80" value="${escapeAttribute(note.title)}" aria-label="Note title"><button type="button" class="btn-secondary btn-sm" data-pip-unpin="saved-note" data-pip-item-id="${escapeAttribute(note.id)}">Unpin note</button></header>
        <div
          id="saved-note-pip-content-${escapeAttribute(note.id)}"
          class="sticky-note-card__content"
          data-pip-saved-content="${escapeAttribute(note.id)}"
          data-note-content="${escapeAttribute(note.id)}"
          contenteditable="true"
          role="textbox"
          aria-multiline="true"
          aria-label="Note content"
          data-placeholder="Write a thought…"
          spellcheck="true"
        >${getStickyNoteContentHtml(note)}</div>
        ${renderStickyNoteScreenshot(note)}
        <div class="sticky-note-card__actions">
          ${renderStickyNoteScreenshotButton(note.id)}
          ${renderStickyNoteMoreMenu(note.id, `
            <div class="sticky-note-card__colors" role="group" aria-label="Note color">
              ${LOCKIN_NOTE_COLORS.map(({ value, label }) => `
                <button type="button" class="lockin-note-swatch ${color === value ? "is-selected" : ""}" data-pip-note-color="${value}" data-pip-saved-color="${escapeAttribute(note.id)}" data-color="${value}" aria-label="${label}" aria-pressed="${color === value}" style="--swatch-color:${value}"></button>
              `).join("")}
              <label class="lockin-sticky-note__custom">Custom<input type="color" value="${color}" data-pip-saved-custom="${escapeAttribute(note.id)}" aria-label="Choose a custom sticky note color"></label>
            </div>
            ${getStickyNoteScreenshot(note) ? `<button type="button" class="btn-secondary btn-sm" data-note-screenshot-remove="${escapeAttribute(note.id)}">Remove screenshot</button>` : ""}
          `)}
        </div>
      </section>
    `;
  }).join("");
  pipWindow.document.body.classList.toggle("has-pinned-timer", Boolean(hasTimer));
  pipWindow.document.body.classList.toggle("has-pinned-note", Boolean(noteMarkup));
  pipWindow.document.body.style.setProperty("--pip-note-count", String(noteItems.length));
  pipWindow.document.body.style.setProperty("--pip-item-count", String(pictureInPictureItems.length));
  pipWindow.document.body.innerHTML = `<main class="questify-pip-layout">${timerMarkup}${noteMarkup}</main>`;
  pipWindow.document.title = "Questify — Pinned tools";
  attachPictureInPictureHandlers(pipWindow);
  if (activeTimer) updateLockInPictureInPicture(activeTimer, getLockInElapsedSeconds(activeTimer));
  pipWindow.document.body.classList.toggle("is-floating-transparent", state.preferences.floatingWindowsTransparent);
  resizePictureInPictureWindow();
}

function renderLockInPipDial(periodLabel) {
  const ticks = Array.from({ length: 60 }, (_, minute) => {
    const innerY = minute % 5 === 0 ? 11 : 8;
    return `<line class="lockin-pip__dial-tick ${minute % 5 === 0 ? "is-major" : ""}" data-lockin-pip-tick="${minute}" x1="60" y1="4" x2="60" y2="${innerY}" transform="rotate(${minute * 6} 60 60)"></line>`;
  }).join("");
  return `
    <div class="lockin-pip__clock">
      <svg class="lockin-pip__dial" viewBox="0 0 120 120" role="progressbar" aria-label="${periodLabel} session progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
        <circle class="lockin-pip__dial-track" cx="60" cy="60" r="48"></circle>
        <g class="lockin-pip__dial-ticks" aria-hidden="true">${ticks}</g>
        <circle id="lockin-pip-progress" class="lockin-pip__dial-marker" cx="60" cy="12" r="3.5"></circle>
      </svg>
      <div class="lockin-pip__clock-readout">
        <strong id="lockin-pip-timer" aria-label="${periodLabel} time remaining"></strong>
        <span>MIN</span>
        <span class="sr-only" id="lockin-pip-timer-detail"></span>
      </div>
    </div>
  `;
}

function startNewLockInFromPictureInPicture(completedId) {
  const completed = state.challenges.find((challenge) =>
    challenge.id === completedId && challenge.isLockIn && challenge.completed
  );
  if (!completed) {
    showToast("That completed timer is no longer available.");
    return;
  }

  const result = startLockIn(
    completed.title,
    completed.targetMinutes,
    completed.difficulty,
    state.preferences.blockNotificationsDuringLockIn,
    Array.isArray(completed.breakSchedule)
      ? completed.breakSchedule
      : completed.breaksEnabled
        ? getDefaultLockInBreakSchedule(completed.targetMinutes)
        : []
  );
  if (!result.ok) {
    showToast(result.error);
    return;
  }

  const active = getActiveLockIn();
  if (!active) {
    console.error("A new Lock In session was not available after starting its timer.");
    showToast("Questify couldn't start a new timer. Please try again.");
    return;
  }
  pictureInPictureItems = pictureInPictureItems.filter((item) =>
    item.kind !== "timer" || item.id !== completedId
  );
  pictureInPictureItems.push({ kind: "timer", id: active.id });
  renderView();
  renderPictureInPictureContent();
  showToast("A new Lock In timer has started.");
}

function attachPictureInPictureHandlers(pipWindow) {
  attachStickyNoteMenuDismissHandlers(pipWindow.document);
  attachStickyNoteEditorHandlers(pipWindow.document);
  pipWindow.document.querySelectorAll("[data-pip-unpin]").forEach((button) => {
    button.addEventListener("click", () => {
      removePictureInPictureItem(button.dataset.pipUnpin, button.dataset.pipItemId || getActiveLockIn()?.id);
    });
  });
  pipWindow.document.querySelector("[data-pip-pause]")?.addEventListener("click", () => {
    const current = getActiveLockIn();
    if (!current) return;
    current.isPaused ? resumeLockIn(current.id) : pauseLockIn(current.id);
    renderView();
  });
  pipWindow.document.querySelector("[data-pip-add-time]")?.addEventListener("click", () => {
    const current = getActiveLockIn();
    if (!current) return;
    addLockInTime(current.id, 10);
    updateLockInTimerDisplay();
  });
  pipWindow.document.querySelector("[data-pip-break-start]")?.addEventListener("click", () => {
    const current = getActiveLockIn();
    if (current && startLockInBreak(current.id)) renderView();
  });
  pipWindow.document.querySelector("[data-pip-break-end]")?.addEventListener("click", (event) => {
    finishLockInBreak(event.currentTarget.dataset.pipBreakEnd);
  });
  pipWindow.document.querySelector("[data-pip-finish]")?.addEventListener("click", (event) => {
    const active = getActiveLockIn();
    if (!active || active.id !== event.currentTarget.dataset.pipFinish) return;
    finishLockIn(active.id);
    renderView();
  });
  pipWindow.document.querySelector("[data-pip-finished-close]")?.addEventListener("click", (event) => {
    removePictureInPictureItem("timer", event.currentTarget.dataset.pipFinishedClose);
  });
  pipWindow.document.querySelector("[data-pip-new-timer]")?.addEventListener("click", (event) => {
    const id = event.currentTarget.dataset.pipNewTimer;
    const active = getActiveLockIn();
    if (active?.id === id) finishLockIn(id);
    startNewLockInFromPictureInPicture(id);
  });
  pipWindow.document.querySelector("[data-pip-complete-close]")?.addEventListener("click", (event) => {
    const id = event.currentTarget.dataset.pipCompleteClose;
    finishLockIn(id);
    removePictureInPictureItem("timer", id);
  });
  pipWindow.document.querySelectorAll("[data-pip-session-note]").forEach((sessionNoteInput) => {
    sessionNoteInput.addEventListener("input", () => {
      const current = getActiveLockIn();
      if (!current || current.id !== sessionNoteInput.dataset.pipSessionNote) return;
      current.sessionNote = sessionNoteInput.value.slice(0, 500);
      saveState();
      syncSessionNoteInput();
    });
  });
  pipWindow.document.querySelectorAll("[data-pip-session-color]").forEach((button) => {
    button.addEventListener("click", () => {
      if (getActiveLockIn()?.id === button.dataset.pipSessionColor) {
        updateLockInNoteColor(button.dataset.pipNoteColor);
      }
    });
  });
  pipWindow.document.querySelectorAll("[data-pip-saved-color]").forEach((button) => {
    button.addEventListener("click", () => {
      updateStickyNoteColor(button.dataset.pipSavedColor, button.dataset.color);
    });
  });
  pipWindow.document.querySelectorAll("[data-pip-session-custom]").forEach((input) => {
    input.addEventListener("input", () => {
      if (getActiveLockIn()?.id === input.dataset.pipSessionCustom) {
        updateLockInNoteColor(input.value);
      }
    });
  });
  pipWindow.document.querySelectorAll("[data-pip-saved-custom]").forEach((input) => {
    input.addEventListener("input", () => {
      updateStickyNoteColor(input.dataset.pipSavedCustom, input.value);
    });
  });
}

function resizePictureInPictureWindow() {
  const pipWindow = lockInPictureInPictureWindow;
  if (!pipWindow || pipWindow.closed) return;
  const { width, height } = getPictureInPictureWindowSize(pictureInPictureItems);
  if (pictureInPictureRequestedSize?.width === width &&
      pictureInPictureRequestedSize?.height === height) return;
  pictureInPictureRequestedSize = { width, height };
  pipWindow.requestAnimationFrame(() => {
    if (pipWindow.closed || pipWindow !== lockInPictureInPictureWindow) return;
    const latestSize = getPictureInPictureWindowSize(pictureInPictureItems);
    if (latestSize.width !== width || latestSize.height !== height) {
      pictureInPictureRequestedSize = null;
      resizePictureInPictureWindow();
      return;
    }
    try {
      pipWindow.resizeTo(width, height);
    } catch (error) {
      pictureInPictureRequestedSize = null;
      console.warn("The browser couldn't resize the Picture-in-Picture window:", error);
    }
  });
}

function getPictureInPictureWindowSize(items) {
  const noteItems = items.filter((item) => item.kind !== "timer");
  const noteCount = noteItems.length;
  const hasTimer = items.some((item) => item.kind === "timer");
  const width = Math.max(PICTURE_IN_PICTURE_MIN_SIZE.width, noteCount ? 400 : 300);
  const height = Math.max(PICTURE_IN_PICTURE_MIN_SIZE.height, hasTimer
    ? noteCount ? Math.min(800, 600 + (noteCount - 1) * 220) : 320
    : Math.min(700, 360 + Math.max(0, noteCount - 1) * 220));
  return { width, height };
}

function removePictureInPictureItem(kind, id = null) {
  const previousLength = pictureInPictureItems.length;
  pictureInPictureItems = pictureInPictureItems.filter((item) =>
    item.kind !== kind || (id && item.id !== id)
  );
  if (pictureInPictureItems.length === previousLength) return;
  closePictureInPictureIfEmpty();
  renderPictureInPictureContent();
  updatePictureInPicturePinButtons();
}

async function togglePictureInPictureItem(item) {
  if (isMobileDevice()) {
    showPictureInPictureDeviceMessage();
    return;
  }
  if (!supportsDocumentPictureInPicture()) {
    showToast("Picture-in-Picture isn't supported in this browser. You can still use the Questify window.");
    return;
  }
  if (isPictureInPictureItemPinned(item)) {
    removePictureInPictureItem(item.kind, item.id);
    return;
  }
  try {
    const pipWindow = await ensurePictureInPictureWindow(item);
    if (pictureInPictureItems.some((pinnedItem) =>
      pinnedItem.kind === item.kind && pinnedItem.id === item.id
    )) return;
    pictureInPictureItems.push(item);
    renderPictureInPictureContent();
    updatePictureInPicturePinButtons();
    pipWindow.focus();
    showToast(`${item.kind === "timer" ? "Timer" : "Note"} pinned above windows.`);
  } catch (error) {
    console.error("Could not pin a Questify tool in Picture-in-Picture:", error);
    showToast("The browser couldn't open Picture-in-Picture. Try pinning again from Questify.");
  }
}

function closeSessionNotePictureInPicture() {
  removePictureInPictureItem("session-note");
}

function syncSessionNotePictureInPicture() {
  const pipWindow = lockInPictureInPictureWindow;
  if (!pipWindow || pipWindow.closed) return;
  const active = getActiveLockIn();
  const pinnedNotes = pictureInPictureItems.filter((item) => item.kind === "session-note");
  if (pinnedNotes.some((item) => item.id !== active?.id)) {
    pictureInPictureItems = pictureInPictureItems.filter((item) =>
      item.kind !== "session-note" || item.id === active?.id
    );
    renderPictureInPictureContent();
    updatePictureInPicturePinButtons();
  }
  if (!active) {
    closeSessionNotePictureInPicture();
    return;
  }
  const note = pipWindow.document.querySelector(".session-note-pip");
  const color = /^#[0-9a-f]{6}$/i.test(active.sessionNoteColor || "") ? active.sessionNoteColor : "#fff1a8";
  pipWindow.document.body.classList.toggle("is-floating-transparent", state.preferences.floatingWindowsTransparent);
  note?.style.setProperty("--lockin-note-color", color);
  note?.style.setProperty("--lockin-note-ink", getLockInNoteInk(color));
  const input = pipWindow.document.querySelector(`[data-pip-session-note="${CSS.escape(active.id)}"]`);
  if (input && pipWindow.document.activeElement !== input) input.value = active.sessionNote || "";
  pipWindow.document.querySelectorAll("[data-pip-session-color]").forEach((button) => {
    const selected = button.dataset.pipNoteColor === color;
    button.classList.toggle("is-selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  const customColor = pipWindow.document.querySelector(`[data-pip-session-custom="${CSS.escape(active.id)}"]`);
  if (customColor) customColor.value = color;
}

function toggleSessionNotePictureInPicture() {
  const active = getActiveLockIn();
  if (active) togglePictureInPictureItem({ kind: "session-note", id: active.id });
}

function syncSessionNoteInput() {
  const active = getActiveLockIn();
  const input = document.getElementById("lockin-note-input");
  if (input && document.activeElement !== input) input.value = active?.sessionNote || "";
}

function openLockInFocusWindow() {
  const focusUrl = new URL(window.location.href);
  focusUrl.searchParams.set("focus", "lockin");
  focusUrl.hash = "";
  const popupHeight = getActiveLockIn() ? 760 : 560;
  const focusWindow = window.open(
    focusUrl.toString(),
    "questify-lockin-focus",
    `popup=yes,width=440,height=${popupHeight},resizable=yes,scrollbars=no`
  );
  if (!focusWindow) {
    showToast("The focus window was blocked. Allow pop-ups, or keep using the Lock In page here.");
    return;
  }
  focusWindow.focus();
}

function renderLockInFocusWindow() {
  const active = getActiveLockIn();
  return `
    <section class="lockin-focus-window ${active ? "is-active" : "is-setup"}" aria-labelledby="lockin-focus-window-title">
      <header class="lockin-focus-window__header">
        <div class="lockin-focus-window__brand">
          <div><p class="dashboard-section__eyebrow">FOCUS SPACE</p><h1 id="lockin-focus-window-title">${escapeHTML(active?.title || "Questify Lock In")}</h1></div>
        </div>
        ${active ? `<button type="button" id="lockin-picture-in-picture-btn" class="btn-secondary btn-sm" aria-label="${isPictureInPictureItemPinned({ kind: "timer", id: active.id }) ? "Unpin timer" : "Pin timer above other windows"}">${isPictureInPictureItemPinned({ kind: "timer", id: active.id }) ? "Unpin timer" : "Pin timer"}</button>` : ""}
        <button type="button" id="lockin-focus-window-close" class="btn-secondary btn-sm">Close</button>
      </header>
      ${renderLockInPanel()}
    </section>
  `;
}

function updateLockInPictureInPictureButton() {
  const button = document.getElementById("lockin-picture-in-picture-btn");
  if (button) {
    const active = getActiveLockIn();
    const isPinned = Boolean(active && isPictureInPictureItemPinned({ kind: "timer", id: active.id }));
    button.textContent = isPinned ? "Unpin timer" : "Pin timer";
    button.setAttribute("aria-label", isPinned ? "Unpin timer" : "Pin timer above other windows");
  }
}

function updatePictureInPicturePinButtons() {
  updateLockInPictureInPictureButton();
  updateSessionNotePictureInPictureButton();
  updateSavedNotePictureInPictureButton();
}

function updateLockInPictureInPicture(active, elapsedSec) {
  const pipWindow = lockInPictureInPictureWindow;
  if (!pipWindow || pipWindow.closed || !isPictureInPictureItemPinned({ kind: "timer", id: active.id })) return;
  pipWindow.document.documentElement.dataset.theme = document.documentElement.dataset.theme;
  applyDisplayPreferences(pipWindow.document.documentElement);
  pipWindow.document.body.classList.toggle("is-floating-transparent", state.preferences.floatingWindowsTransparent);
  const title = pipWindow.document.getElementById("lockin-pip-title");
  const timer = pipWindow.document.getElementById("lockin-pip-timer");
  const progress = pipWindow.document.getElementById("lockin-pip-progress");
  const timerPanel = pipWindow.document.querySelector(".lockin-pip");
  const showCompleteActions = elapsedSec >= active.targetMinutes * 60 && !active.isOnBreak;
  const correctPanelState = active.isOnBreak
    ? timerPanel?.classList.contains("lockin-pip--break")
    : showCompleteActions
      ? timerPanel?.classList.contains("lockin-pip--finished")
      : !timerPanel?.classList.contains("lockin-pip--break") &&
        !timerPanel?.classList.contains("lockin-pip--finished");
  if (!correctPanelState) {
    renderPictureInPictureContent();
    return;
  }
  if (title) title.textContent = active.isOnBreak ? `${active.title} · Break` : active.title;
  const durationSeconds = active.isOnBreak
    ? (Number(active.breakDurationMinutes) || 5) * 60
    : active.targetMinutes * 60;
  const elapsedSeconds = active.isOnBreak ? getLockInBreakElapsedSeconds(active) : elapsedSec;
  const remainingSeconds = Math.max(0, durationSeconds - elapsedSeconds);
  const progressPercent = (elapsedSeconds / durationSeconds) * 100;
  const clampedPercent = Math.min(100, Math.max(0, progressPercent));
  if (timer) {
    timer.textContent = String(Math.ceil(remainingSeconds / 60));
    timer.setAttribute(
      "aria-label",
      `${active.isPaused ? "Paused. " : ""}${active.isOnBreak ? "Break" : "Focus"} time remaining: ${formatLockInClock(remainingSeconds)}`
    );
    const timerDetail = pipWindow.document.getElementById("lockin-pip-timer-detail");
    if (timerDetail) {
      timerDetail.textContent = `${active.isPaused ? "Paused. " : ""}${active.isOnBreak ? "Break" : "Focus"} remaining ${formatLockInClock(remainingSeconds)}`;
    }
  }
  if (progress) {
    const angle = (clampedPercent / 100) * Math.PI * 2;
    progress.setAttribute("cx", String(60 + Math.sin(angle) * 48));
    progress.setAttribute("cy", String(60 - Math.cos(angle) * 48));
    progress.closest('[role="progressbar"]')?.setAttribute("aria-valuenow", String(Math.round(clampedPercent)));
  }
  const activeTickCount = Math.ceil(60 * clampedPercent / 100);
  pipWindow.document.querySelectorAll("[data-lockin-pip-tick]").forEach((tick, index) => {
    tick.classList.toggle("is-active", index < activeTickCount);
  });
  const pauseButton = pipWindow.document.querySelector("[data-pip-pause]");
  if (pauseButton) pauseButton.textContent = active.isPaused
    ? active.isOnBreak ? "Resume break" : "Resume"
    : active.isOnBreak ? "Pause break" : "Pause";
}

async function ensurePictureInPictureWindow(item) {
  if (lockInPictureInPictureWindow && !lockInPictureInPictureWindow.closed) return lockInPictureInPictureWindow;
  if (pictureInPictureRequest) return pictureInPictureRequest;
  pictureInPictureRequest = (async () => {
    const existingWindow = window.documentPictureInPicture.window;
    if (existingWindow && !existingWindow.closed) {
      lockInPictureInPictureWindow = existingWindow;
      pictureInPictureRequestedSize = null;
      return existingWindow;
    }
    const { width, height } = getPictureInPictureWindowSize([item]);
    const pipWindow = await window.documentPictureInPicture.requestWindow({
      width,
      height,
      preferInitialWindowPlacement: true,
    });
    lockInPictureInPictureWindow = pipWindow;
    pictureInPictureRequestedSize = { width, height };
    preparePictureInPictureWindow(pipWindow);
    pipWindow.addEventListener("pagehide", () => {
      if (lockInPictureInPictureWindow !== pipWindow) return;
      lockInPictureInPictureWindow = null;
      pictureInPictureRequestedSize = null;
      pictureInPictureItems = [];
      updatePictureInPicturePinButtons();
    }, { once: true });
    return pipWindow;
  })();
  try {
    return await pictureInPictureRequest;
  } finally {
    pictureInPictureRequest = null;
  }
}

function closePictureInPictureIfEmpty() {
  if (pictureInPictureItems.length) return;
  const pipWindow = lockInPictureInPictureWindow;
  lockInPictureInPictureWindow = null;
  pictureInPictureRequestedSize = null;
  if (pipWindow && !pipWindow.closed) pipWindow.close();
  updatePictureInPicturePinButtons();
}

function closeLockInPictureInPicture() {
  removePictureInPictureItem("timer");
}

function openLockInPictureInPicture() {
  const active = getActiveLockIn();
  if (!active) {
    showToast("Start a Lock In session before pinning its timer.");
    return;
  }
  togglePictureInPictureItem({ kind: "timer", id: active.id });
}

function renderLockInTimerPopup() {
  const active = getActiveLockIn();
  if (!active) {
    return `<section class="lockin-timer-window"><header class="lockin-timer-window__header"><strong>No active Lock In</strong><button class="btn-secondary btn-sm" data-timer-window-close aria-label="Close timer window">×</button></header><p class="text-muted">Start a focus session in Questify to use its timer window.</p></section>`;
  }
  const elapsedSec = getLockInElapsedSeconds(active);
  const isComplete = elapsedSec >= active.targetMinutes * 60 && !active.isOnBreak;
  const timerReadout = active.isOnBreak
    ? `${formatLockInClock(Math.max(0, (Number(active.breakDurationMinutes) || 5) * 60 - getLockInBreakElapsedSeconds(active)))} break`
    : formatLockInClock(Math.max(0, active.targetMinutes * 60 - elapsedSec));
  return `
    <section class="lockin-timer-window" aria-label="Lock In timer pop-out">
      <header class="lockin-timer-window__header">
        <strong>${escapeHTML(active.title)}</strong>
        <button type="button" class="btn-secondary btn-sm" data-timer-pin aria-label="Pin timer above other windows">Pin</button>
        <button type="button" class="btn-secondary btn-sm" data-timer-window-close aria-label="Close timer window">×</button>
      </header>
      <div class="lockin-timer-window__readout" id="lockin-timer">${timerReadout}</div>
      <p id="lockin-status" class="lockin-status">${active.isOnBreak ? (active.isPaused ? "Break paused" : "On a short break") : active.isPaused ? "Paused" : isComplete ? "Focus block complete" : "Locked in..."}</p>
      <div class="lockin-timer-window__track"><span id="lockin-progress-fill" style="width:${Math.min(100, (elapsedSec / (active.targetMinutes * 60)) * 100)}%"></span></div>
      <div class="lockin-timer-window__actions">
        ${isComplete
          ? `<button type="button" class="btn-secondary btn-sm" data-timer-complete-close="${escapeAttribute(active.id)}">Close timer</button>
             <button type="button" class="btn-secondary btn-sm" data-timer-new="${escapeAttribute(active.id)}">Start new timer</button>
             <button type="button" class="btn btn-sm" id="lockin-add-time-btn" data-id="${escapeAttribute(active.id)}">Continue +10 min</button>`
          : `<button type="button" class="btn-secondary btn-sm" id="lockin-pause-btn" data-id="${escapeAttribute(active.id)}">${active.isPaused ? "Resume" : "Pause"}</button>
             ${active.isOnBreak
               ? `<button type="button" class="btn-secondary btn-sm" data-timer-break-end="${escapeAttribute(active.id)}">End break</button>`
               : `<button type="button" class="btn-secondary btn-sm" data-timer-break-start="${escapeAttribute(active.id)}">Take 5-minute break</button>
                  <button type="button" class="btn-secondary btn-sm" id="lockin-add-time-btn" data-id="${escapeAttribute(active.id)}">+10 min</button>`}`
        }
      </div>
    </section>
  `;
}

function renderLockInPanel() {
  const active = getActiveLockIn();
  const initialDuration = Math.min(240, Math.max(1, parseInt(state.preferences.lastLockInDuration, 10) || 60));

  if (active) {
    const elapsedSeconds = getLockInElapsedSeconds(active);
    const breakDurationSeconds = (Number(active.breakDurationMinutes) || 5) * 60;
    const clockProgressPercent = active.isOnBreak
      ? Math.min(100, (getLockInBreakElapsedSeconds(active) / breakDurationSeconds) * 100)
      : Math.min(100, (elapsedSeconds / (active.targetMinutes * 60)) * 100);
    const remainingSeconds = active.isOnBreak
      ? Math.max(0, breakDurationSeconds - getLockInBreakElapsedSeconds(active))
      : Math.max(0, active.targetMinutes * 60 - elapsedSeconds);
    const clockMinutes = Math.ceil(remainingSeconds / 60);
    return `
      <div class="card lockin-panel lockin-panel--active" id="lockin-panel">
        <div class="lockin-panel__header">
          <span class="lockin-panel__badge">${renderAppIcon("lock")} Lock In</span>
          <div class="lockin-panel__header-tools">
            <span id="lockin-status" class="lockin-status">${active.isOnBreak ? (active.isPaused ? "Break paused" : "On a short break") : active.isPaused ? "Paused" : "Locked in..."}</span>
            ${!isLockInFocusWindow && !isLockInTimerWindow
              ? `<button type="button" class="btn-secondary btn-sm lockin-open-window-btn">Open focus window ↗</button>`
              : ""}
            ${!isLockInFocusWindow && !isLockInTimerWindow
              ? `<button type="button" class="btn-secondary btn-sm" id="lockin-picture-in-picture-btn" aria-label="${isPictureInPictureItemPinned({ kind: "timer", id: active.id }) ? "Unpin timer" : "Pin timer above other windows"}">${isPictureInPictureItemPinned({ kind: "timer", id: active.id }) ? "Unpin timer" : "Pin timer"}</button>`
              : ""}
          </div>
        </div>
        ${isLockInFocusWindow ? "" : `<h3 class="lockin-panel__title">${escapeHTML(active.title)}</h3>`}
        <div class="lockin-focus-clock">
          <svg id="lockin-progress-fill" class="lockin-focus-clock__dial" viewBox="0 0 240 240" role="progressbar" aria-label="Focus session progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(clockProgressPercent)}">
            <circle class="lockin-focus-clock__face" cx="120" cy="120" r="112"></circle>
            ${Array.from({ length: 24 }, (_, index) => `
              <line
                class="lockin-focus-clock__tick ${index < Math.ceil(24 * clockProgressPercent / 100) ? "is-active" : ""}"
                data-lockin-clock-tick="${index}"
                x1="120" y1="18" x2="120" y2="35"
                transform="rotate(${index * 15} 120 120)"
              ></line>
            `).join("")}
            <circle id="lockin-clock-marker" class="lockin-focus-clock__marker" cx="120" cy="18" r="6"></circle>
          </svg>
          <div class="lockin-focus-clock__readout" aria-live="off">
            <span id="lockin-timer" class="lockin-timer">${clockMinutes}</span>
            <span class="lockin-timer__unit">min</span>
          </div>
        </div>
        <p id="lockin-xp-preview" class="lockin-xp-preview text-muted">~0 XP so far</p>
        <div class="lockin-focus-controls">
          <div class="lockin-focus-controls__copy">
            <strong>Mute Questify notifications</strong>
            <span class="text-muted">Mutes routine in-app alerts and daily reminders. Timer and break milestone alerts still appear.</span>
          </div>
          <div
            id="lockin-notifications-switch"
            class="theme-switch ${state.preferences.blockNotificationsDuringLockIn ? "is-on" : ""}"
            role="switch"
            aria-checked="${state.preferences.blockNotificationsDuringLockIn}"
            aria-label="Mute Questify notifications during Lock In"
            tabindex="0"
          ><div class="theme-switch__knob"></div></div>
        </div>
        <div class="lockin-panel__actions lockin-panel__actions--secondary">
          <button id="lockin-pause-btn" class="btn-secondary btn-sm" data-id="${active.id}">
            ${active.isPaused ? "Resume" : "Pause"}
          </button>
          ${active.isOnBreak
            ? `<button id="lockin-break-btn" class="btn-secondary btn-sm" data-id="${active.id}">End break and resume focus</button>`
            : !active.isPaused
              ? `<button id="lockin-break-btn" class="btn-secondary btn-sm" data-id="${active.id}">Take a 5-minute break</button>`
              : ""}
          ${active.isOnBreak ? "" : `<button id="lockin-add-time-btn" class="btn-secondary btn-sm" data-id="${active.id}">+10 min</button>`}
        </div>
        <div class="lockin-panel__actions">
          <button id="lockin-finish-btn" class="btn btn-sm" data-id="${active.id}">Finish Session</button>
          <button id="lockin-cancel-btn" class="btn-secondary btn-sm" data-id="${active.id}">Cancel</button>
        </div>
        ${renderLockInStickyNote()}
      </div>
    `;
  }

  return `
    <div class="card lockin-panel" id="lockin-panel">
      <div class="lockin-panel__header">
        <span class="lockin-panel__badge">${renderAppIcon("lock")} Lock In</span>
        <button type="button" class="btn-secondary btn-sm lockin-open-window-btn">Open focus window ↗</button>
      </div>
      <form id="lockin-start-form" class="lockin-start-form" novalidate>
        <label for="lockin-title-input" class="sr-only">Session title</label>
        <input
          type="text"
          id="lockin-title-input"
          placeholder="e.g. Deep work"
          autocomplete="off"
          maxlength="50"
        />
        <div class="lockin-start-form__difficulty">
          <label for="lockin-difficulty-select" class="sr-only">Difficulty</label>
          <select id="lockin-difficulty-select" class="difficulty-select">
            <option value="easy">Easy</option>
            <option value="medium" selected>Medium</option>
            <option value="hard">Hard</option>
          </select>
        </div>
        <div class="lockin-duration-control">
          <div class="lockin-duration-control__heading">
            <span>Session length</span>
            ${shouldShowFirstRunGuidance() ? `<span class="text-muted">Pick a focus block</span>` : ""}
          </div>
          <div class="lockin-duration-options" role="group" aria-label="Session duration">
            ${LOCKIN_DURATION_OPTIONS.map(
              (mins) => `
                <button
                  type="button"
                  class="lockin-duration-option ${mins === initialDuration ? "is-selected" : ""}"
                  data-duration="${mins}"
                  aria-pressed="${mins === initialDuration}"
                >${mins} min</button>
              `
            ).join("")}
            <button
              type="button"
              class="lockin-duration-option"
              data-duration="custom"
              aria-pressed="false"
            >Custom</button>
          </div>
          <input type="hidden" id="lockin-duration-select" value="${[15, 25, 45, 60, 90].includes(initialDuration) ? initialDuration : "custom"}" />
          <label for="lockin-custom-minutes-input" class="sr-only">Custom duration in minutes</label>
          <input
            type="number"
            id="lockin-custom-minutes-input"
            class="lockin-custom-input ${[15, 25, 45, 60, 90].includes(initialDuration) ? "is-hidden" : ""}"
            placeholder="Enter minutes (1–240)"
            min="1"
            max="240"
            step="1"
            value="${[15, 25, 45, 60, 90].includes(initialDuration) ? "" : initialDuration}"
          />
        </div>
        <div class="lockin-start-quiet">
          <label for="lockin-start-quiet-input">
            <input id="lockin-start-quiet-input" type="checkbox" ${state.preferences.blockNotificationsDuringLockIn ? "checked" : ""}>
            <span>
              <strong>Mute Questify notifications</strong>
              <small>Mutes routine in-app alerts and daily reminders. Timer and break milestone alerts still appear.</small>
            </span>
          </label>
        </div>
        ${renderLockInBreakSettings(initialDuration)}
        <button type="submit" class="btn lockin-start-form__submit">Start focus session</button>
      </form>
      <p class="error-text" id="lockin-error" role="alert" aria-live="polite"></p>
      ${renderLockInStickyNote()}
    </div>
  `;
}

// -------------------------------------
// Challenges: render a single card
// -------------------------------------
function renderChallengeCard(challenge, { showEdit = true } = {}) {
  const difficulty = ["easy", "medium", "hard"].includes(challenge.difficulty)
    ? challenge.difficulty
    : "easy";
  const difficultyLabel = getDifficultyConfig(difficulty).label;
  const category = getCategoryConfig(challenge.category || "general");
  const scheduledDate = getChallengeScheduledDate(challenge);
  const dateLabel = escapeHTML(formatScheduledDateLabel(scheduledDate));
  const urgency = challenge.completed ? null : getUrgencyStatus(challenge);
  const recurrence = challenge.recurrence || "none";
  const xpValue = getChallengeXpValue(challenge);
  const actualMinutes = Number.isFinite(Number(challenge.actualMinutes)) ? Number(challenge.actualMinutes) : 0;
  const targetMinutes = Number.isFinite(Number(challenge.targetMinutes)) ? Number(challenge.targetMinutes) : 0;
  const isEditing = showEdit && editingChallengeId === challenge.id;

  const urgencyTag =
    urgency === "overdue"
      ? `<span class="urgency-tag urgency-overdue">Overdue</span>`
      : urgency === "due-today"
      ? `<span class="urgency-tag urgency-due-today">Due Today</span>`
      : "";

  const recurrenceTag =
    recurrence !== "none"
      ? `<span class="recurrence-tag" title="Repeats ${getRecurrenceConfig(recurrence).label.toLowerCase()}">${renderAppIcon("repeat")} ${getRecurrenceConfig(recurrence).label}</span>`
      : "";

  let actionsHTML;
  if (confirmingChallengeDeleteSeriesId === challenge.id) {
    actionsHTML = `
      <span class="challenge-card__delete-confirm">Delete every occurrence in this series?</span>
      <button type="button" class="btn-sm btn-delete" data-action="delete-series-confirm">Delete series</button>
      <button type="button" class="btn-sm btn-secondary" data-action="delete-series-cancel">Keep series</button>
    `;
  } else if (challenge.archived) {
    actionsHTML = `
      <button class="btn-sm btn-secondary" data-action="unarchive">Restore</button>
      <details class="challenge-card__more">
        <summary aria-label="More actions for ${escapeAttribute(challenge.title)}">More</summary>
        <div class="challenge-card__more-menu">
          <button type="button" class="btn-sm btn-delete" data-action="delete">Delete this challenge</button>
          ${recurrence !== "none" ? `<button type="button" class="btn-sm btn-delete" data-action="delete-series">Delete whole series</button>` : ""}
        </div>
      </details>
    `;
  } else if (challenge.completed) {
    actionsHTML = `
      <button class="btn-sm btn-complete" disabled>Done</button>
      <button class="btn-sm btn-secondary" data-action="archive">Archive</button>
      <details class="challenge-card__more">
        <summary aria-label="More actions for ${escapeAttribute(challenge.title)}">More</summary>
        <div class="challenge-card__more-menu">
          <button type="button" class="btn-sm btn-delete" data-action="delete">Delete this challenge</button>
          ${recurrence !== "none" ? `<button type="button" class="btn-sm btn-delete" data-action="delete-series">Delete whole series</button>` : ""}
        </div>
      </details>
    `;
  } else {
    actionsHTML = `
      <button class="btn-sm btn-complete challenge-card__complete" data-action="complete">${renderAppIcon("check")} Complete</button>
      ${showEdit ? `<button type="button" class="btn-sm btn-secondary challenge-card__edit" data-action="edit">Edit</button>` : ""}
      <details class="challenge-card__more">
        <summary class="challenge-card__more-trigger" aria-label="More actions for ${escapeAttribute(challenge.title)}">More <span aria-hidden="true">⌄</span></summary>
        <div class="challenge-card__more-menu">
          <button type="button" class="btn-sm btn-delete" data-action="delete">Delete this challenge</button>
          ${recurrence !== "none" ? `<button type="button" class="btn-sm btn-delete" data-action="delete-series">Delete whole series</button>` : ""}
        </div>
      </details>
    `;
  }

  return `
    <article class="card challenge-card ${challenge.completed ? "is-completed" : ""} ${challenge.archived ? "is-archived" : ""} ${isEditing ? "is-editing" : ""}" data-id="${escapeAttribute(challenge.id)}">
      <div class="challenge-card__main">
        <div class="challenge-card__info">
          <div class="challenge-card__title-line">
            <h3 class="challenge-card__title">${escapeHTML(challenge.title)}</h3>
            <span class="challenge-card__xp">+${xpValue} XP</span>
          </div>
          <div class="challenge-card__meta">
            <span class="difficulty-tag difficulty-${difficulty}">${difficultyLabel}</span>
            <span class="category-tag" title="${category.label}">${renderAppIcon(category.icon)} ${category.label}</span>
            ${recurrenceTag}
            ${urgencyTag}
            ${challenge.isLockIn ? `<span class="challenge-card__date">${renderAppIcon("clock")} ${actualMinutes ? `Locked in ${actualMinutes}m` : `Target ${targetMinutes}m`}</span>` : ""}
            ${!challenge.completed && !challenge.isLockIn ? `<span class="challenge-card__date">${renderAppIcon("calendar")} ${dateLabel}</span>` : ""}
          </div>
        </div>
        <div class="challenge-card__actions">${actionsHTML}</div>
      </div>
      ${isEditing ? `
        <form class="challenge-edit-form" data-challenge-edit-form="${escapeAttribute(challenge.id)}" novalidate>
          <label class="challenge-form-field challenge-form-field--title">
            <span>Challenge name</span>
            <input name="title" value="${escapeAttribute(challenge.title)}" maxlength="${VALIDATION_RULES.challengeTitle.maxLength}" required>
          </label>
          <div class="challenge-edit-form__fields">
            <label class="challenge-form-field">
              <span>Difficulty</span>
              <select name="difficulty">${Object.entries(DIFFICULTY_CONFIG).map(([id, config]) => `<option value="${id}" ${difficulty === id ? "selected" : ""}>${config.label} · ${config.xpValue} XP</option>`).join("")}</select>
            </label>
            <label class="challenge-form-field">
              <span>Category</span>
              <select name="category">${Object.entries(CATEGORY_CONFIG).filter(([id]) => id !== "lockin").map(([id, config]) => `<option value="${id}" ${(challenge.category || "general") === id ? "selected" : ""}>${config.label}</option>`).join("")}</select>
            </label>
            <label class="challenge-form-field">
              <span>Repeat</span>
              <select name="recurrence">${Object.entries(RECURRENCE_CONFIG).map(([id, config]) => `<option value="${id}" ${recurrence === id ? "selected" : ""}>${config.label}</option>`).join("")}</select>
            </label>
            <label class="challenge-form-field">
              <span>Due date</span>
              <input type="date" name="scheduledDate" value="${escapeAttribute(scheduledDate)}" required>
            </label>
            ${recurrence !== "none" && challenge.recurrenceSeriesId ? `
              <label class="challenge-form-field challenge-edit-form__scope">
                <span>Apply changes to</span>
                <select name="scope">
                  <option value="series">This and future challenges</option>
                  <option value="single">This challenge only</option>
                </select>
              </label>
            ` : ""}
          </div>
          <p class="challenge-edit-form__error" role="alert" aria-live="polite"></p>
          <div class="challenge-edit-form__actions">
            <button type="submit" class="btn btn-sm">Save changes</button>
            <button type="button" class="btn-secondary btn-sm" data-action="cancel-edit">Cancel</button>
          </div>
        </form>
      ` : ""}
    </article>
  `;
}

// -------------------------------------
// Onboarding tour: slide content (data as config, same pattern as BADGES)
// -------------------------------------
const TOUR_STEPS = [
  {
    view: "dashboard",
    section: "Dashboard",
    selector: ".dashboard-habits-card__header",
    title: "Check in on your habits",
    body: "See your daily progress and complete the next three habits here. Check-ins stay in sync with Habits and Calendar.",
  },
  {
    view: "dashboard",
    section: "Dashboard",
    selector: ".dashboard-level-chip",
    title: "See your progress build",
    body: "Challenges and habit check-ins earn XP. Your level and progress are always visible from the dashboard.",
  },
  {
    view: "habits",
    section: "Habits",
    selector: "#habit-template-open-btn",
    title: "Start with a habit template",
    body: "Preview a recommended routine before building from scratch. Add the habits that fit, then customize them as you go.",
  },
  {
    view: "habits",
    section: "Habits",
    selector: "#add-habit-input",
    title: "Build a routine that fits",
    body: "Create, edit, archive, or check in to daily habits. Your check-ins sync with the dashboard and calendar; deleting a checked habit asks before its history is removed.",
  },
  {
    view: "habits",
    section: "Habits",
    selector: ".habit-analytics-tabs",
    title: "Understand your consistency",
    body: "Switch between daily, weekly, and monthly summaries to review check-ins, streaks, and missed days.",
  },
  {
    view: "calendar",
    section: "Calendar",
    selector: ".calendar-view-heading",
    title: "Explore your activity",
    body: "Review habits, challenge completions, streaks, and XP together. Today is emphasized, future dates are dimmed, and habit updates stay in sync.",
  },
  {
    view: "lockin",
    section: "Lock In",
    selector: ".lockin-duration-control",
    title: "Set up a focused session",
    body: "Name your session, choose a difficulty, and pick a 25, 45, 60, 90-minute, or custom focus block. You can mute Questify notifications for the session.",
  },
  {
    view: "notes",
    section: "Sticky Notes",
    selector: ".sticky-notes-heading",
    title: "Keep ideas close",
    body: "Pin saved notes into the same Picture-in-Picture window as your timer. Each pinned item can be removed independently.",
  },
  {
    view: "badges",
    section: "Badges",
    selector: ".badge-progress-summary",
    title: "Celebrate every kind of progress",
    body: "Earn badges across Questify's habits, challenges, focus sessions, and other features. See what you've unlocked and what to work toward next.",
  },
  {
    view: "profile",
    section: "Profile",
    selector: ".profile-weekly-activity__heading",
    title: "Your stats in one place",
    body: "Profile brings your personal details, XP, habit check-ins, challenge progress, badges, and activity history together.",
  },
  {
    view: "settings",
    section: "Settings",
    selector: ".settings-data-actions button:first-child",
    title: "Keep your data backed up",
    body: "Export a JSON backup or import one to restore your progress on this device. Import replaces the current local data, so export a copy first if you may need it.",
  },
];

function startProductTour() {
  tourStep = 0;
  isTourActive = true;
  tourTargetView = TOUR_STEPS[tourStep].view;
  navigateTo(tourTargetView);
}

function finishTour(completed = false) {
  state.user.hasSeenTour = true;
  if (completed) {
    state.user.hasCompletedTour = true;
    checkBadges({ skipSave: true });
  }
  saveState();
  isTourActive = false;
  clearTourPositioning();
  navigateTo(isCurrentPolicyAccepted() ? "dashboard" : "consent");
}

function renderTourOverlay() {
  const step = TOUR_STEPS[tourStep];
  if (!step) return "";
  const last = tourStep === TOUR_STEPS.length - 1;
  return `
    <div class="onboarding-tour-overlay" aria-hidden="true"></div>
    <section class="onboarding-tour-bubble card" id="onboarding-tour-bubble" role="dialog" aria-modal="false" aria-labelledby="tour-title" aria-describedby="tour-description">
      <div class="onboarding-tour-bubble__topline">
        <span>${escapeHTML(step.section || "QUESTIFY QUICK TOUR")}</span>
        <span>${tourStep + 1} of ${TOUR_STEPS.length}</span>
      </div>
      <h2 id="tour-title">${escapeHTML(step.title)}</h2>
      <p id="tour-description">${escapeHTML(step.body)}</p>
      <div class="onboarding-tour-progress" role="progressbar" aria-label="Tour progress" aria-valuenow="${tourStep + 1}" aria-valuemin="1" aria-valuemax="${TOUR_STEPS.length}">
        <span style="width:${((tourStep + 1) / TOUR_STEPS.length) * 100}%"></span>
      </div>
      <div class="onboarding-tour-actions">
        <button type="button" class="btn-secondary btn-sm" id="tour-skip-btn">Skip tour</button>
        <div>
          <button type="button" class="btn-secondary btn-sm" id="tour-previous-btn" ${tourStep === 0 ? "disabled" : ""}>Previous</button>
          <button type="button" class="btn btn-sm" id="tour-next-btn">${last ? "Finish tour" : "Next"}</button>
        </div>
      </div>
    </section>
  `;
}

function positionTourOverlay() {
  const step = TOUR_STEPS[tourStep];
  const target = step && document.querySelector(step.selector);
  const bubble = document.getElementById("onboarding-tour-bubble");
  if (!bubble) return;
  document.querySelectorAll(".tour-highlight").forEach((element) => {
    if (element !== target) element.classList.remove("tour-highlight");
  });
  const isMobile = window.matchMedia("(max-width: 767.98px)").matches;
  if (isMobile) {
    bubble.style.left = "";
    bubble.style.right = "";
    bubble.style.top = "auto";
    bubble.style.bottom = "";
    bubble.style.maxHeight = "";
    if (target) {
      target.classList.add("tour-highlight");
      document.getElementById("app-header")?.classList.add("is-tour-target");
    }
    return;
  }
  if (!target) {
    bubble.style.left = `${Math.max(16, (window.innerWidth - bubble.offsetWidth) / 2)}px`;
    bubble.style.top = `${Math.max(16, (window.innerHeight - bubble.offsetHeight) / 2)}px`;
    return;
  }
  target.classList.add("tour-highlight");
  document.getElementById("app-header")?.classList.add("is-tour-target");
  const rect = target.getBoundingClientRect();
  const margin = 16;
  bubble.style.maxHeight = `${Math.max(0, window.innerHeight - margin * 2)}px`;
  const bubbleRect = bubble.getBoundingClientRect();
  const maxLeft = Math.max(margin, window.innerWidth - bubbleRect.width - margin);
  const left = Math.min(maxLeft, Math.max(
    margin,
    rect.left + rect.width / 2 - bubbleRect.width / 2
  ));
  const belowTop = rect.bottom + 14;
  const aboveTop = rect.top - bubbleRect.height - 14;
  const preferredTop = belowTop + bubbleRect.height <= window.innerHeight - margin
    ? belowTop
    : aboveTop >= margin
      ? aboveTop
      : rect.top + rect.height / 2 - bubbleRect.height / 2;
  const maxTop = Math.max(margin, window.innerHeight - bubbleRect.height - margin);
  const top = Math.min(maxTop, Math.max(margin, preferredTop));
  bubble.style.left = `${left}px`;
  bubble.style.top = `${top}px`;
}

function clearTourPositioning() {
  window.removeEventListener("scroll", positionTourOverlay);
  window.removeEventListener("resize", positionTourOverlay);
  document.querySelectorAll(".tour-highlight").forEach((target) => {
    target.classList.remove("tour-highlight");
  });
  document.getElementById("app-header")?.classList.remove("is-tour-target");
}

function attachTourHandlers() {
  const step = TOUR_STEPS[tourStep];
  if (!step) return;
  const target = document.querySelector(step.selector);
  const isMobile = window.matchMedia("(max-width: 767.98px)").matches;
  window.addEventListener("scroll", positionTourOverlay, { passive: true });
  window.addEventListener("resize", positionTourOverlay);
  if (target && !target.getClientRects().length && isMobile) {
    document.querySelector(".app-nav")?.classList.add("is-more-open");
    document.getElementById("nav-more-toggle")?.setAttribute("aria-expanded", "true");
  }
  if (isMobile && target) {
    positionTourOverlay();
    const bubble = document.getElementById("onboarding-tour-bubble");
    const targetRect = target.getBoundingClientRect();
    const headerBottom = document.getElementById("app-header")?.getBoundingClientRect().bottom || 0;
    const visibleTop = Math.max(16, headerBottom + 12);
    const visibleBottom = (bubble?.getBoundingClientRect().top || window.innerHeight) - 12;
    const visibleHeight = Math.max(0, visibleBottom - visibleTop);
    const targetTop = targetRect.height > visibleHeight
      ? visibleTop
      : Math.min(Math.max(targetRect.top, visibleTop), visibleBottom - targetRect.height);
    const scrollDelta = targetRect.top - targetTop;
    if (Math.abs(scrollDelta) > 1) window.scrollBy({ top: scrollDelta, behavior: "auto" });
  } else {
    target?.scrollIntoView({
      block: "nearest",
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  }
  positionTourOverlay();
  document.getElementById("tour-next-btn")?.addEventListener("click", () => {
    if (tourStep === TOUR_STEPS.length - 1) {
      finishTour(true);
      return;
    }
    tourStep += 1;
    tourTargetView = TOUR_STEPS[tourStep].view;
    navigateTo(tourTargetView, false);
  });
  document.getElementById("tour-previous-btn")?.addEventListener("click", () => {
    if (tourStep === 0) return;
    tourStep -= 1;
    tourTargetView = TOUR_STEPS[tourStep].view;
    navigateTo(tourTargetView, false);
  });
  document.getElementById("tour-skip-btn")?.addEventListener("click", () => finishTour(false));
  document.getElementById("tour-next-btn")?.focus();
}

function isCurrentPolicyAccepted() {
  return state.legalAcceptance?.policyVersion === LEGAL_POLICY_VERSION &&
    Boolean(state.legalAcceptance.acceptedAt);
}

let analyticsScriptRequested = false;

function loadAnalyticsAfterConsent() {
  if (
    analyticsScriptRequested ||
    !isCurrentPolicyAccepted() ||
    isFloatingPopupWindow ||
    isStickyNoteWindow ||
    isLockInTimerWindow ||
    isSessionNoteWindow ||
    isLockInFocusWindow
  ) {
    return;
  }

  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push({ "gtm.start": Date.now(), event: "gtm.js" });

  const script = document.createElement("script");
  script.async = true;
  script.src = "https://www.googletagmanager.com/gtm.js?id=GTM-PLR36HV7";
  script.addEventListener("error", () => {
    analyticsScriptRequested = false;
    console.error("Google Tag Manager could not be loaded.");
  }, { once: true });

  analyticsScriptRequested = true;
  document.head.appendChild(script);
}

let confirmingNoteDeleteId = null;

const STICKY_NOTE_CONTENT_LIMIT = 2000;
const STICKY_NOTE_SCREENSHOT_MAX_LENGTH = 400000;
const STICKY_NOTE_SCREENSHOT_TOTAL_LIMIT = 1200000;
const STICKY_NOTE_FORMAT_COMMANDS = new Set([
  "bold",
  "italic",
  "underline",
  "strikeThrough",
  "insertUnorderedList",
]);

function sanitizeStickyNoteHtml(value) {
  const parsed = new DOMParser().parseFromString(String(value || ""), "text/html");
  const allowedTags = new Set(["b", "strong", "i", "em", "u", "s", "del", "strike", "ul", "ol", "li", "p", "div", "br"]);
  const serialize = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return escapeHTML(node.textContent || "");
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName.toLowerCase();
    const children = [...node.childNodes].map(serialize).join("");
    if (tag === "br") return "<br>";
    if (!allowedTags.has(tag)) return children;
    return `<${tag}>${children}</${tag}>`;
  };
  return [...parsed.body.childNodes].map(serialize).join("").slice(0, 10000);
}

function getStickyNoteContentHtml(note) {
  if (typeof note.contentHtml === "string" && note.contentHtml) {
    return sanitizeStickyNoteHtml(note.contentHtml);
  }
  return escapeHTML(note.content || "");
}

function getStickyNoteScreenshot(note) {
  const value = note?.screenshotDataUrl;
  return typeof value === "string" &&
    value.length <= STICKY_NOTE_SCREENSHOT_MAX_LENGTH &&
    /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
    ? value
    : "";
}

function saveStickyNoteContent(note, editor) {
  let text = editor.innerText || editor.textContent || "";
  if (text.length > STICKY_NOTE_CONTENT_LIMIT) {
    text = text.slice(0, STICKY_NOTE_CONTENT_LIMIT);
    editor.textContent = text;
    if (!editor.dataset.limitNotified) showToast("Sticky notes support up to 2,000 characters.");
    editor.dataset.limitNotified = "true";
    note.contentHtml = escapeHTML(text);
  } else {
    delete editor.dataset.limitNotified;
    note.contentHtml = sanitizeStickyNoteHtml(editor.innerHTML);
  }
  note.content = text;
}

function renderStickyNoteContentEditor(note, id) {
  return `
    <div
      id="${escapeAttribute(id)}"
      class="sticky-note-card__content"
      data-note-content="${escapeAttribute(note.id)}"
      contenteditable="true"
      role="textbox"
      aria-multiline="true"
      aria-label="Note content for ${escapeAttribute(note.title || "Untitled note")}"
      data-placeholder="Write a thought…"
      spellcheck="true"
    >${getStickyNoteContentHtml(note)}</div>
  `;
}

function renderStickyNoteToolbar(noteId, includeQuickFormats = true) {
  const formats = [
    { command: "bold", label: "Bold", icon: "<strong>B</strong>", quick: true },
    { command: "italic", label: "Italic", icon: "<em>I</em>" },
    { command: "underline", label: "Underline", icon: "<u>U</u>" },
    { command: "strikeThrough", label: "Strikethrough", icon: "<s>S</s>" },
    { command: "insertUnorderedList", label: "Bulleted list", icon: "•", quick: true },
  ].filter((format) => includeQuickFormats || !format.quick);
  return `
    <div class="sticky-note-card__toolbar" role="toolbar" aria-label="Text formatting">
      ${formats.map(({ command, label, icon }) => `
        <button type="button" data-note-format="${command}" data-note-format-id="${escapeAttribute(noteId)}" aria-label="${label}" title="${label}">${icon}</button>
      `).join("")}
    </div>
  `;
}

function renderStickyNoteQuickFormatButtons(noteId) {
  return `
    <button type="button" class="sticky-note-card__format-button sticky-note-card__format-button--bold" data-note-format="bold" data-note-format-id="${escapeAttribute(noteId)}" aria-label="Bold" title="Bold"><strong>B</strong></button>
    <button type="button" class="sticky-note-card__format-button sticky-note-card__format-button--list" data-note-format="insertUnorderedList" data-note-format-id="${escapeAttribute(noteId)}" aria-label="Bulleted list" title="Bulleted list"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="2.5" cy="3.5" r="0.8" fill="currentColor"></circle><circle cx="2.5" cy="8" r="0.8" fill="currentColor"></circle><circle cx="2.5" cy="12.5" r="0.8" fill="currentColor"></circle><path d="M5 3.5h8M5 8h8M5 12.5h8" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.4"></path></svg></button>
  `;
}

function renderStickyNoteScreenshotButton(noteId) {
  return `
    <button type="button" class="sticky-note-card__screenshot" data-note-screenshot="${escapeAttribute(noteId)}" aria-label="Capture a screenshot from a chosen screen or window" title="Capture a screenshot from a chosen screen or window">
      ${renderAppIcon("camera")}<span>Screenshot</span>
    </button>
  `;
}

function renderStickyNoteMoreMenu(noteId, content, open = false, includeQuickFormats = true) {
  return `
    <details class="sticky-note-card__more" ${open ? "open" : ""}>
      <summary aria-label="More note options" title="More note options"><span aria-hidden="true">•••</span></summary>
      <div class="sticky-note-card__menu">
        ${renderStickyNoteToolbar(noteId, includeQuickFormats)}
        ${content}
      </div>
    </details>
  `;
}

const stickyNoteMenuDismissRoots = new WeakSet();

function attachStickyNoteMenuDismissHandlers(root = document) {
  if (stickyNoteMenuDismissRoots.has(root)) return;
  stickyNoteMenuDismissRoots.add(root);

  root.addEventListener("click", (event) => {
    const target = event.target;
    if (target && typeof target.closest === "function" && target.closest(".sticky-note-card__more")) return;
    root.querySelectorAll(".sticky-note-card__more[open]").forEach((menu) => {
      menu.open = false;
    });
  });

  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const openMenus = [...root.querySelectorAll(".sticky-note-card__more[open]")];
    if (!openMenus.length) return;
    event.preventDefault();
    const focusedMenu = event.target?.closest?.(".sticky-note-card__more[open]") || openMenus[0];
    openMenus.forEach((menu) => {
      menu.open = false;
    });
    focusedMenu.querySelector("summary")?.focus();
  });
}

function renderStickyNoteScreenshot(note) {
  const screenshot = getStickyNoteScreenshot(note);
  if (!screenshot) return "";
  return `
    <figure class="sticky-note-screenshot">
      <img src="${escapeAttribute(screenshot)}" alt="Screenshot attached to ${escapeAttribute(note.title || "sticky note")}" loading="eager" decoding="async">
    </figure>
  `;
}

async function captureStickyNoteScreenshot(noteId) {
  if (typeof navigator.mediaDevices?.getDisplayMedia !== "function") {
    showToast("Screen capture isn't available in this browser.");
    return;
  }

  let stream = null;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    const metadataReady = new Promise((resolve, reject) => {
      video.addEventListener("loadedmetadata", resolve, { once: true });
      video.addEventListener("error", reject, { once: true });
    });
    video.srcObject = stream;
    await metadataReady;
    await video.play();
    await new Promise((resolve) => {
      if (typeof video.requestVideoFrameCallback === "function") {
        video.requestVideoFrameCallback(() => resolve());
      } else {
        requestAnimationFrame(() => resolve());
      }
    });

    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) throw new Error("The selected screen has no video frame.");

    let screenshotDataUrl = "";
    for (const maxDimension of [1280, 960, 640]) {
      const scale = Math.min(1, maxDimension / Math.max(width, height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("A canvas context was unavailable.");
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      screenshotDataUrl = canvas.toDataURL("image/jpeg", 0.62);
      if (screenshotDataUrl.length <= STICKY_NOTE_SCREENSHOT_MAX_LENGTH) break;
    }

    if (screenshotDataUrl.length > STICKY_NOTE_SCREENSHOT_MAX_LENGTH) {
      showToast("That screenshot is too large to save with this note.");
      return;
    }
    const note = state.notes.find((item) => item.id === noteId);
    if (!note) {
      showToast("This note is no longer available.");
      return;
    }
    const otherScreenshotSize = state.notes.reduce((total, item) =>
      item.id === noteId ? total : total + getStickyNoteScreenshot(item).length, 0);
    if (otherScreenshotSize + screenshotDataUrl.length > STICKY_NOTE_SCREENSHOT_TOTAL_LIMIT) {
      showToast("Remove an older screenshot before attaching another one.");
      return;
    }
    const previousScreenshot = note.screenshotDataUrl;
    const previousUpdatedAt = note.updatedAt;
    note.screenshotDataUrl = screenshotDataUrl;
    note.updatedAt = new Date().toISOString();
    if (!saveState()) {
      note.screenshotDataUrl = previousScreenshot || "";
      note.updatedAt = previousUpdatedAt;
      showToast("Questify couldn't save the screenshot. Check this device's available storage.");
      return;
    }
    syncStickyNotePopupEditor(note);
    if (lockInPictureInPictureWindow && !lockInPictureInPictureWindow.closed) {
      renderPictureInPictureContent();
    }
    renderView();
    showToast("Screenshot captured and attached to your note.");
  } catch (error) {
    if (error?.name === "NotAllowedError" || error?.name === "AbortError") {
      showToast("Screenshot capture was canceled.");
      return;
    }
    console.error("Could not capture a sticky-note screenshot:", error);
    showToast("Questify couldn't capture that screenshot. Please try again.");
  } finally {
    stream?.getTracks().forEach((track) => track.stop());
  }
}

function removeStickyNoteScreenshot(noteId) {
  const note = state.notes.find((item) => item.id === noteId);
  if (!note) {
    showToast("This note is no longer available.");
    return;
  }
  const previousScreenshot = note.screenshotDataUrl;
  const previousUpdatedAt = note.updatedAt;
  note.screenshotDataUrl = "";
  note.updatedAt = new Date().toISOString();
  if (!saveState()) {
    note.screenshotDataUrl = previousScreenshot || "";
    note.updatedAt = previousUpdatedAt;
    showToast("Questify couldn't update this note. Check this device's available storage.");
    return;
  }
  renderView();
  if (lockInPictureInPictureWindow && !lockInPictureInPictureWindow.closed) {
    renderPictureInPictureContent();
  }
  showToast("Screenshot removed from your note.");
}

function renderStickyNotesPage() {
  const notes = [...state.notes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const favorites = notes.filter((note) => note.favorite);
  const otherNotes = notes.filter((note) => !note.favorite);
  return `
    <section class="sticky-notes-page" aria-labelledby="sticky-notes-title">
      <header class="view-heading sticky-notes-heading">
        <div>
          <p class="dashboard-section__eyebrow">YOUR THOUGHTS, IN ONE PLACE</p>
          <h1 id="sticky-notes-title">Sticky Notes</h1>
        </div>
        <button type="button" class="btn" id="create-sticky-note">＋ New note</button>
      </header>
      ${notes.length
        ? `${favorites.length ? `
              <section class="sticky-notes-group" aria-labelledby="favorite-notes-title">
                <h2 id="favorite-notes-title">Favorites</h2>
                <div class="sticky-notes-grid">${favorites.map((note) => renderStickyNoteCard(note)).join("")}</div>
              </section>
            ` : ""}
            ${otherNotes.length ? `
              <section class="sticky-notes-group" aria-labelledby="all-notes-title">
                ${favorites.length ? `<h2 id="all-notes-title">All notes</h2>` : ""}
                <div class="sticky-notes-grid">${otherNotes.map((note) => renderStickyNoteCard(note)).join("")}</div>
              </section>
            ` : ""}`
        : `<div class="card sticky-notes-empty">
            <span class="sticky-notes-empty__icon" aria-hidden="true">▤</span>
            <h2>Your note space is clear</h2>
            <p class="text-muted">Create a note for ideas you want to keep after your focus session ends.</p>
          </div>`
      }
    </section>
  `;
}

function renderStickyNotePopup() {
  const note = state.notes.find((item) => item.id === stickyNoteWindowId);
  if (!note) {
    return `
      <section class="sticky-note-window__empty card">
        <p class="dashboard-section__eyebrow">STICKY NOTES</p>
        <h1>This note is no longer available</h1>
        <p class="text-muted">It may have been deleted in another Questify window.</p>
        <button type="button" class="btn-secondary" data-note-window-close>Close window</button>
      </section>
    `;
  }
  const color = /^#[0-9a-f]{6}$/i.test(note.color || "") ? note.color : "#fff1a8";
  const isPinnedAboveWindows = isPictureInPictureItemPinned({ kind: "saved-note", id: note.id });
  return `
    <section class="sticky-note-window" aria-label="Sticky note window">
      <article class="sticky-note-card sticky-note-card--window" data-note-card="${escapeAttribute(note.id)}" style="--lockin-note-color:${color};--lockin-note-ink:${getLockInNoteInk(color)}">
        <div class="sticky-note-card__header">
          <span class="sticky-note-card__pin-indicator">Sticky note</span>
          <span class="sticky-note-card__updated">${escapeHTML(formatRelativeTime(note.updatedAt))}</span>
          <button type="button" class="btn-secondary btn-sm" id="saved-note-pip-btn" aria-label="${isPinnedAboveWindows ? "Unpin note" : "Pin note above other windows"}">${isPinnedAboveWindows ? "Unpin note" : "Pin note"}</button>
          <button type="button" class="btn-secondary btn-sm" data-note-window-close aria-label="Close sticky note">×</button>
        </div>
        <label class="sr-only" for="note-window-title">Note title</label>
        <input id="note-window-title" class="sticky-note-card__title" type="text" maxlength="80" value="${escapeAttribute(note.title)}" data-note-title="${escapeAttribute(note.id)}" aria-label="Note title">
        <label class="sr-only" for="note-window-content">Note content</label>
        ${renderStickyNoteContentEditor(note, "note-window-content")}
        ${renderStickyNoteScreenshot(note)}
        <div class="sticky-note-card__actions">
          ${renderStickyNoteScreenshotButton(note.id)}
          ${renderStickyNoteMoreMenu(note.id, `
            <div class="sticky-note-card__colors" role="group" aria-label="Note color">
              ${LOCKIN_NOTE_COLORS.map(({ value, label }) => `
                <button type="button" class="lockin-note-swatch ${color === value ? "is-selected" : ""}" data-note-color-id="${escapeAttribute(note.id)}" data-note-color="${value}" aria-label="${label}" aria-pressed="${color === value}" style="--swatch-color:${value}"></button>
              `).join("")}
              <label class="lockin-sticky-note__custom">Custom<input type="color" value="${color}" data-note-custom-color="${escapeAttribute(note.id)}" aria-label="Choose a custom note color"></label>
            </div>
            ${getStickyNoteScreenshot(note) ? `<button type="button" class="btn-secondary btn-sm" data-note-screenshot-remove="${escapeAttribute(note.id)}">Remove screenshot</button>` : ""}
          `)}
        </div>
        <div class="sticky-note-window__sync" role="status">Edits save automatically and sync with Questify.</div>
      </article>
    </section>
  `;
}

function updateSavedNotePictureInPictureButton() {
  const button = document.getElementById("saved-note-pip-btn");
  if (button) {
    const isPinned = isPictureInPictureItemPinned({ kind: "saved-note", id: stickyNoteWindowId });
    button.textContent = isPinned ? "Unpin note" : "Pin note";
    button.setAttribute("aria-label", isPinned ? "Unpin note" : "Pin note above other windows");
  }
  document.querySelectorAll("[data-note-pip]").forEach((noteButton) => {
    const isPinned = isPictureInPictureItemPinned({ kind: "saved-note", id: noteButton.dataset.notePip });
    const label = noteButton.querySelector(".sticky-note-card__pin-label");
    const shortLabel = noteButton.querySelector(".sticky-note-card__pin-label-short");
    if (label) label.textContent = isPinned ? "Unpin note" : "Pin note";
    if (shortLabel) shortLabel.textContent = isPinned ? "Unpin" : "Pin";
    noteButton.setAttribute("aria-label", isPinned ? "Unpin note" : "Pin note above other windows");
  });
}

function closeSavedNotePictureInPicture(noteId = null) {
  if (noteId) removePictureInPictureItem("saved-note", noteId);
  else removePictureInPictureItem("saved-note");
}

function syncSavedNotePictureInPicture() {
  const pipWindow = lockInPictureInPictureWindow;
  if (!pipWindow || pipWindow.closed) return;
  const pinnedNotes = pictureInPictureItems.filter((item) => item.kind === "saved-note");
  const availableIds = new Set(state.notes.map((note) => note.id));
  if (pinnedNotes.some((item) => !availableIds.has(item.id))) {
    pictureInPictureItems = pictureInPictureItems.filter((item) =>
      item.kind !== "saved-note" || availableIds.has(item.id)
    );
    if (!pictureInPictureItems.length) closePictureInPictureIfEmpty();
    renderPictureInPictureContent();
  }
  if (!pictureInPictureItems.some((item) => item.kind === "saved-note")) {
    return;
  }
  pipWindow.document.documentElement.dataset.theme = document.documentElement.dataset.theme;
  pipWindow.document.body.classList.toggle("is-floating-transparent", state.preferences.floatingWindowsTransparent);
  pinnedNotes.forEach((item) => {
    const note = state.notes.find((savedNote) => savedNote.id === item.id);
    if (!note) return;
    const card = pipWindow.document.querySelector(`[data-pip-saved-note="${CSS.escape(note.id)}"]`);
    const color = /^#[0-9a-f]{6}$/i.test(note.color || "") ? note.color : "#fff1a8";
    card?.style.setProperty("--lockin-note-color", color);
    card?.style.setProperty("--lockin-note-ink", getLockInNoteInk(color));
    const title = pipWindow.document.querySelector(`[data-pip-saved-title="${CSS.escape(note.id)}"]`);
    if (title && pipWindow.document.activeElement !== title) title.value = note.title;
    const content = pipWindow.document.querySelector(`[data-pip-saved-content="${CSS.escape(note.id)}"]`);
    if (content && pipWindow.document.activeElement !== content) content.innerHTML = getStickyNoteContentHtml(note);
    const updated = pipWindow.document.querySelector(`[data-pip-saved-updated="${CSS.escape(note.id)}"]`);
    if (updated) updated.textContent = `Updated ${formatRelativeTime(note.updatedAt)}`;
    card?.querySelectorAll("[data-pip-saved-color]").forEach((button) => {
      const selected = button.dataset.color === color;
      button.classList.toggle("is-selected", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
    const customColor = card?.querySelector(`[data-pip-saved-custom="${CSS.escape(note.id)}"]`);
    if (customColor) customColor.value = color;
  });
  resizePictureInPictureWindow();
}

function syncStickyNotePopupEditor(note) {
  if (!isStickyNoteWindow || note.id !== stickyNoteWindowId) return;
  const title = [...document.querySelectorAll("[data-note-title]")]
    .find((input) => input.dataset.noteTitle === note.id);
  const content = [...document.querySelectorAll("[data-note-content]")]
    .find((input) => input.dataset.noteContent === note.id);
  if (title && document.activeElement !== title) title.value = note.title;
  if (content && document.activeElement !== content) content.innerHTML = getStickyNoteContentHtml(note);
  const card = [...document.querySelectorAll("[data-note-card]")]
    .find((element) => element.dataset.noteCard === note.id);
  const updated = card?.querySelector(".sticky-note-card__updated");
  if (updated) updated.textContent = formatRelativeTime(note.updatedAt);
  document.title = `${note.title || "Sticky Note"} — Questify`;
}

function toggleSavedNotePictureInPicture(noteId = stickyNoteWindowId) {
  const note = state.notes.find((item) => item.id === noteId);
  if (!note) {
    showToast("This sticky note could not be found.");
    return;
  }
  togglePictureInPictureItem({ kind: "saved-note", id: note.id });
}

function renderFloatingPopupItem(item) {
  if (item.kind === "timer") {
    const active = getActiveLockIn();
    if (!active || active.id !== item.id) {
      return `<article class="floating-tool-card"><p class="text-muted">This Lock In session has ended.</p><button type="button" class="btn-secondary btn-sm" data-floating-remove="${escapeAttribute(item.kind)}" data-floating-item-id="${escapeAttribute(item.id)}">Remove</button></article>`;
    }
    return `
      <article class="floating-tool-card floating-tool-card--timer" aria-label="Lock In timer">
        <div class="floating-tool-card__heading">
          <div><p class="eyebrow">LOCK IN</p><h2>${escapeHTML(active.title)}</h2></div>
          <button type="button" class="btn-secondary btn-sm" data-floating-remove="${escapeAttribute(item.kind)}" data-floating-item-id="${escapeAttribute(item.id)}">Unpin</button>
        </div>
        <div class="floating-tool-timer" data-floating-timer>${formatLockInClock(Math.max(0, active.targetMinutes * 60 - getLockInElapsedSeconds(active)))}</div>
        <p class="lockin-status" data-floating-timer-status>${active.isPaused ? "Paused" : "Locked in..."}</p>
        <div class="floating-tool-track"><span data-floating-progress></span></div>
        <div class="floating-tool-card__actions">
          <button type="button" class="btn-secondary btn-sm" data-floating-pause="${escapeAttribute(active.id)}">${active.isPaused ? "Resume" : "Pause"}</button>
          <button type="button" class="btn-secondary btn-sm" data-floating-add-time="${escapeAttribute(active.id)}">+10 min</button>
        </div>
      </article>
    `;
  }

  if (item.kind === "session-note") {
    const active = getActiveLockIn();
    if (!active || active.id !== item.id) {
      return `<article class="floating-tool-card"><p class="text-muted">This session note is no longer available.</p><button type="button" class="btn-secondary btn-sm" data-floating-remove="${escapeAttribute(item.kind)}" data-floating-item-id="${escapeAttribute(item.id)}">Remove</button></article>`;
    }
    const color = /^#[0-9a-f]{6}$/i.test(active.sessionNoteColor || "") ? active.sessionNoteColor : "#fff1a8";
    return `
      <article class="floating-tool-card floating-tool-card--note" style="--lockin-note-color:${color};--lockin-note-ink:${getLockInNoteInk(color)}">
        <div class="floating-tool-card__heading"><h2>Session note</h2><button type="button" class="btn-secondary btn-sm" data-floating-remove="${escapeAttribute(item.kind)}" data-floating-item-id="${escapeAttribute(item.id)}">Unpin</button></div>
        <label class="sr-only" for="floating-session-note-${escapeAttribute(item.id)}">Session note</label>
        <textarea id="floating-session-note-${escapeAttribute(item.id)}" data-floating-session-note="${escapeAttribute(item.id)}" maxlength="500" placeholder="Keep your next thought here…">${escapeHTML(active.sessionNote || "")}</textarea>
        <div class="floating-tool-colors" role="group" aria-label="Session note color">
          ${LOCKIN_NOTE_COLORS.map(({ value, label }) => `<button type="button" class="lockin-note-swatch ${color === value ? "is-selected" : ""}" data-floating-session-color="${escapeAttribute(item.id)}" data-color="${value}" aria-label="${label}" aria-pressed="${color === value}" style="--swatch-color:${value}"></button>`).join("")}
          <label class="lockin-sticky-note__custom">Custom<input type="color" value="${color}" data-floating-session-custom="${escapeAttribute(item.id)}" aria-label="Choose a custom session note color"></label>
        </div>
        <button type="button" class="btn-secondary btn-sm" data-floating-session-save="${escapeAttribute(item.id)}">${active.savedNoteId ? "Update Sticky Notes" : "Save to Sticky Notes"}</button>
      </article>
    `;
  }

  const note = state.notes.find((savedNote) => savedNote.id === item.id);
  if (!note) {
    return `<article class="floating-tool-card"><p class="text-muted">This sticky note was deleted.</p><button type="button" class="btn-secondary btn-sm" data-floating-remove="${escapeAttribute(item.kind)}" data-floating-item-id="${escapeAttribute(item.id)}">Remove</button></article>`;
  }
  const color = /^#[0-9a-f]{6}$/i.test(note.color || "") ? note.color : "#fff1a8";
  return `
    <article class="floating-tool-card floating-tool-card--note" style="--lockin-note-color:${color};--lockin-note-ink:${getLockInNoteInk(color)}">
      <div class="floating-tool-card__heading">
        <label class="sr-only" for="floating-saved-note-title-${escapeAttribute(note.id)}">Note title</label>
        <input id="floating-saved-note-title-${escapeAttribute(note.id)}" type="text" maxlength="80" value="${escapeAttribute(note.title)}" data-floating-saved-title="${escapeAttribute(note.id)}" data-note-title="${escapeAttribute(note.id)}">
        <button type="button" class="btn-secondary btn-sm" data-floating-remove="${escapeAttribute(item.kind)}" data-floating-item-id="${escapeAttribute(item.id)}">Unpin</button>
      </div>
      <div
        id="floating-saved-note-content-${escapeAttribute(note.id)}"
        class="sticky-note-card__content"
        data-floating-saved-content="${escapeAttribute(note.id)}"
        data-note-content="${escapeAttribute(note.id)}"
        contenteditable="true"
        role="textbox"
        aria-multiline="true"
        aria-label="Note content"
        data-placeholder="Write a thought…"
        spellcheck="true"
      >${getStickyNoteContentHtml(note)}</div>
      ${renderStickyNoteScreenshot(note)}
      <div class="sticky-note-card__actions">
        ${renderStickyNoteScreenshotButton(note.id)}
        ${renderStickyNoteMoreMenu(note.id, `
          <div class="sticky-note-card__colors floating-tool-colors" role="group" aria-label="Sticky note color">
            ${LOCKIN_NOTE_COLORS.map(({ value, label }) => `<button type="button" class="lockin-note-swatch ${color === value ? "is-selected" : ""}" data-floating-saved-color="${escapeAttribute(note.id)}" data-color="${value}" aria-label="${label}" aria-pressed="${color === value}" style="--swatch-color:${value}"></button>`).join("")}
            <label class="lockin-sticky-note__custom">Custom<input type="color" value="${color}" data-floating-saved-custom="${escapeAttribute(note.id)}" aria-label="Choose a custom sticky note color"></label>
          </div>
          ${getStickyNoteScreenshot(note) ? `<button type="button" class="btn-secondary btn-sm" data-note-screenshot-remove="${escapeAttribute(note.id)}">Remove screenshot</button>` : ""}
        `)}
      </div>
      <small class="floating-tool-updated">Updated ${escapeHTML(formatRelativeTime(note.updatedAt))}</small>
    </article>
  `;
}

function renderFloatingPopupMarkup(group, inPictureInPicture = false, pictureInPictureOpen = false) {
  const isPinned = inPictureInPicture || pictureInPictureOpen;
  return `
    <section class="floating-tool-popup ${inPictureInPicture ? "floating-tool-popup--pip" : ""}">
      <header class="floating-tool-popup__header">
        <div><p class="eyebrow">QUESTIFY FLOATING TOOLS</p><h1>${escapeHTML(getFloatingPopupLabel(group))}</h1></div>
        <div class="floating-tool-popup__actions">
          <button type="button" class="btn-secondary btn-sm" data-floating-pip-toggle aria-label="${isPinned ? "Unpin window" : "Pin window above other windows"}">${isPinned ? "Unpin window" : "Pin window"}</button>
          <button type="button" class="btn-secondary btn-sm" data-floating-close aria-label="Close popup">×</button>
        </div>
      </header>
      <p class="floating-tool-popup__status text-muted" data-floating-status>${isPinned ? "Pinned above other windows. This popup remains available as a fallback." : "This regular popup may not stay on top. Pin above windows if your browser supports it."}</p>
      <div class="floating-tool-popup__items">${group.items.map(renderFloatingPopupItem).join("")}</div>
    </section>
  `;
}

function getFloatingPopupFocus(targetDocument) {
  const active = targetDocument.activeElement;
  const attribute = ["data-floating-session-note", "data-floating-saved-title", "data-floating-saved-content"]
    .find((name) => active?.hasAttribute(name));
  if (!attribute) return null;
  return {
    attribute,
    id: active.getAttribute(attribute),
    selectionStart: active.selectionStart,
    selectionEnd: active.selectionEnd,
  };
}

function restoreFloatingPopupFocus(targetDocument, focus) {
  if (!focus) return;
  const input = [...targetDocument.querySelectorAll(`[${focus.attribute}]`)]
    .find((element) => element.getAttribute(focus.attribute) === focus.id);
  if (!input) return;
  input.focus();
  if (Number.isInteger(focus.selectionStart) && Number.isInteger(focus.selectionEnd)) {
    input.setSelectionRange(focus.selectionStart, focus.selectionEnd);
  }
}

function syncFloatingPopupEditors(targetDocument = document) {
  if (!isFloatingPopupWindow) return;
  const group = getFloatingPopupGroup(floatingPopupId);
  if (!group) return;
  group.items.forEach((item) => {
    if (item.kind === "timer") {
      const active = getActiveLockIn();
      const timer = targetDocument.querySelector("[data-floating-timer]");
      if (active?.id === item.id && timer) {
        const elapsed = getLockInElapsedSeconds(active);
        const remaining = Math.max(0, active.targetMinutes * 60 - elapsed);
        timer.textContent = active.isPaused
          ? `Paused · ${formatLockInClock(remaining)}`
          : remaining > 0
          ? formatLockInClock(remaining)
          : `+${formatLockInClock(elapsed - active.targetMinutes * 60)}`;
        const progress = targetDocument.querySelector("[data-floating-progress]");
        if (progress) progress.style.width = `${Math.min(100, (elapsed / (active.targetMinutes * 60)) * 100)}%`;
        const pause = [...targetDocument.querySelectorAll("[data-floating-pause]")]
          .find((button) => button.dataset.floatingPause === item.id);
        if (pause) pause.textContent = active.isPaused ? "Resume" : "Pause";
        const status = targetDocument.querySelector("[data-floating-timer-status]");
        if (status) status.textContent = active.isPaused ? "Paused" : "Locked in...";
      }
    } else if (item.kind === "session-note") {
      const active = getActiveLockIn();
      const input = [...targetDocument.querySelectorAll("[data-floating-session-note]")]
        .find((element) => element.dataset.floatingSessionNote === item.id);
      if (active?.id === item.id && input && targetDocument.activeElement !== input) {
        input.value = active.sessionNote || "";
      }
    } else {
      const note = state.notes.find((savedNote) => savedNote.id === item.id);
      if (!note) return;
      const title = [...targetDocument.querySelectorAll("[data-floating-saved-title]")]
        .find((input) => input.dataset.floatingSavedTitle === item.id);
      const content = [...targetDocument.querySelectorAll("[data-floating-saved-content]")]
        .find((input) => input.dataset.floatingSavedContent === item.id);
      if (title && targetDocument.activeElement !== title) title.value = note.title;
      if (content && targetDocument.activeElement !== content) content.innerHTML = getStickyNoteContentHtml(note);
    }
  });
}

function attachFloatingPopupHandlers(targetDocument = document) {
  attachStickyNoteMenuDismissHandlers(targetDocument);
  attachStickyNoteEditorHandlers(targetDocument);
  targetDocument.querySelectorAll("[data-floating-pip-toggle]").forEach((button) => {
    button.addEventListener("click", toggleFloatingPopupPictureInPicture);
  });
  targetDocument.querySelectorAll("[data-floating-close]").forEach((button) => {
    button.addEventListener("click", closeFloatingPopup);
  });
  targetDocument.querySelectorAll("[data-floating-remove]").forEach((button) => {
    button.addEventListener("click", () => {
      removeFloatingPopupItem(button.dataset.floatingRemove, button.dataset.floatingItemId);
    });
  });
  targetDocument.querySelectorAll("[data-floating-pause]").forEach((button) => {
    button.addEventListener("click", () => {
      const active = getActiveLockIn();
      if (!active || active.id !== button.dataset.floatingPause) return;
      if (active.isPaused) resumeLockIn(active.id);
      else pauseLockIn(active.id);
      syncFloatingPopupEditors(targetDocument);
    });
  });
  targetDocument.querySelectorAll("[data-floating-add-time]").forEach((button) => {
    button.addEventListener("click", () => addLockInTime(button.dataset.floatingAddTime, 10));
  });
  targetDocument.querySelectorAll("[data-floating-session-note]").forEach((input) => {
    input.addEventListener("input", () => {
      const active = getActiveLockIn();
      if (!active || active.id !== input.dataset.floatingSessionNote) return;
      active.sessionNote = input.value.slice(0, 500);
      saveState();
    });
  });
  targetDocument.querySelectorAll("[data-floating-session-color]").forEach((button) => {
    button.addEventListener("click", () => {
      const active = getActiveLockIn();
      if (!active || active.id !== button.dataset.floatingSessionColor) return;
      active.sessionNoteColor = button.dataset.color;
      saveState();
      renderFloatingPopupContents();
    });
  });
  targetDocument.querySelectorAll("[data-floating-session-custom]").forEach((input) => {
    input.addEventListener("change", () => {
      const active = getActiveLockIn();
      if (!active || active.id !== input.dataset.floatingSessionCustom) return;
      active.sessionNoteColor = input.value;
      saveState();
      renderFloatingPopupContents();
    });
  });
  targetDocument.querySelectorAll("[data-floating-session-save]").forEach((button) => {
    button.addEventListener("click", saveLockInNoteToLibrary);
  });
  targetDocument.querySelectorAll("[data-floating-saved-color]").forEach((button) => {
    button.addEventListener("click", () => {
      const note = state.notes.find((savedNote) => savedNote.id === button.dataset.floatingSavedColor);
      if (!note) return;
      note.color = button.dataset.color;
      note.updatedAt = new Date().toISOString();
      saveState();
      renderFloatingPopupContents();
    });
  });
  targetDocument.querySelectorAll("[data-floating-saved-custom]").forEach((input) => {
    input.addEventListener("change", () => {
      const note = state.notes.find((savedNote) => savedNote.id === input.dataset.floatingSavedCustom);
      if (!note) return;
      note.color = input.value;
      note.updatedAt = new Date().toISOString();
      saveState();
      renderFloatingPopupContents();
    });
  });
}

function renderFloatingPopupContents() {
  if (!isFloatingPopupWindow) return;
  const mainFocus = getFloatingPopupFocus(document);
  let group = getFloatingPopupGroup(floatingPopupId);
  if (!group) {
    try {
      const restored = JSON.parse(sessionStorage.getItem(getFloatingPopupSessionKey(floatingPopupId)) || "null");
      if (restored?.id === floatingPopupId && Array.isArray(restored.items) && restored.items.length) {
        saveFloatingPopupGroup(restored);
        group = getFloatingPopupGroup(floatingPopupId);
      }
    } catch (error) {
      console.error("Could not restore floating popup after a page reload:", error);
    }
  }
  if (!group) {
    mainEl.innerHTML = `<section class="floating-tool-popup__missing"><h1>Popup closed</h1><p class="text-muted">This floating popup is no longer available.</p></section>`;
    floatingPictureInPictureWindow?.close();
    floatingPictureInPictureWindow = null;
    if (window.opener && !window.opener.closed) window.close();
    return;
  }
  try {
    sessionStorage.setItem(getFloatingPopupSessionKey(group.id), JSON.stringify(group));
  } catch (error) {
    console.warn("Could not preserve floating popup state for a page reload:", error);
  }
  document.body.classList.add("is-floating-popup-window");
  document.title = `${getFloatingPopupLabel(group)} — Questify`;
  const pictureInPictureOpen = Boolean(floatingPictureInPictureWindow && !floatingPictureInPictureWindow.closed);
  mainEl.innerHTML = renderFloatingPopupMarkup(group, false, pictureInPictureOpen);
  attachFloatingPopupHandlers();
  syncFloatingPopupEditors();
  restoreFloatingPopupFocus(document, mainFocus);
  if (floatingPictureInPictureWindow && !floatingPictureInPictureWindow.closed) {
    const pipFocus = getFloatingPopupFocus(floatingPictureInPictureWindow.document);
    floatingPictureInPictureWindow.document.title = `${getFloatingPopupLabel(group)} — Questify`;
    floatingPictureInPictureWindow.document.documentElement.dataset.theme = document.documentElement.dataset.theme;
    floatingPictureInPictureWindow.document.body.classList.toggle(
      "is-floating-transparent",
      state.preferences.floatingWindowsTransparent
    );
    floatingPictureInPictureWindow.document.body.innerHTML = renderFloatingPopupMarkup(group, true);
    attachFloatingPopupHandlers(floatingPictureInPictureWindow.document);
    syncFloatingPopupEditors(floatingPictureInPictureWindow.document);
    restoreFloatingPopupFocus(floatingPictureInPictureWindow.document, pipFocus);
  }
}

function removeFloatingPopupItem(kind, id) {
  const group = getFloatingPopupGroup(floatingPopupId);
  if (!group) return;
  group.items = group.items.filter((item) => item.kind !== kind || item.id !== id);
  if (!group.items.length) {
    deleteFloatingPopupGroup(group.id);
    clearFloatingPopupSession(group.id);
    floatingPictureInPictureWindow?.close();
    if (isFloatingPopupWindow) window.close();
    return;
  }
  if (saveFloatingPopupGroup(group)) renderFloatingPopupContents();
}

function removeItemFromAllFloatingPopups(item) {
  getFloatingPopupGroups().forEach((group) => {
    const remaining = group.items.filter((pinnedItem) =>
      pinnedItem.kind !== item.kind || pinnedItem.id !== item.id
    );
    if (remaining.length === group.items.length) return;
    if (!remaining.length) {
      deleteFloatingPopupGroup(group.id);
      if (isFloatingPopupWindow && floatingPopupId === group.id) {
        clearFloatingPopupSession(group.id);
      }
    }
    else saveFloatingPopupGroup({ ...group, items: remaining });
  });
  if (isFloatingPopupWindow) renderFloatingPopupContents();
}

function closeFloatingPopup() {
  deleteFloatingPopupGroup(floatingPopupId);
  clearFloatingPopupSession(floatingPopupId);
  floatingPictureInPictureWindow?.close();
  floatingPictureInPictureWindow = null;
  window.close();
}

async function toggleFloatingPopupPictureInPicture() {
  if (floatingPictureInPictureWindow && !floatingPictureInPictureWindow.closed) {
    floatingPictureInPictureWindow.close();
    return;
  }
  const status = document.querySelector("[data-floating-status]");
  if (isMobileDevice()) {
    showPictureInPictureDeviceMessage();
    if (status) status.textContent = "Always-on-top pins need a supported desktop browser. This popup remains usable.";
    return;
  }
  if (!supportsDocumentPictureInPicture()) {
    if (status) status.textContent = "Picture-in-Picture isn't supported here. This regular popup remains usable but may not stay on top.";
    showToast("Picture-in-Picture isn't available. The popup remains usable but may not stay on top.");
    return;
  }
  try {
    const group = getFloatingPopupGroup(floatingPopupId);
    if (!group) {
      return;
    }
    const pipWindow = await window.documentPictureInPicture.requestWindow({
      ...getPictureInPictureWindowSize(group.items),
      preferInitialWindowPlacement: true,
    });
    floatingPictureInPictureWindow = pipWindow;
    preparePictureInPictureWindow(pipWindow);
    pipWindow.document.body.classList.add("floating-popup-pip-host");
    pipWindow.document.body.innerHTML = renderFloatingPopupMarkup(group, true);
    attachFloatingPopupHandlers(pipWindow.document);
    syncFloatingPopupEditors(pipWindow.document);
    pipWindow.addEventListener("pagehide", () => {
      if (floatingPictureInPictureWindow === pipWindow) floatingPictureInPictureWindow = null;
      const currentStatus = document.querySelector("[data-floating-status]");
      if (currentStatus) currentStatus.textContent = "This regular popup may not stay on top. Pin above windows if your browser supports it.";
      const currentButton = document.querySelector("[data-floating-pip-toggle]");
      if (currentButton) {
        currentButton.textContent = "Pin window";
        currentButton.setAttribute("aria-label", "Pin window above other windows");
      }
      renderFloatingPopupContents();
    }, { once: true });
    const pinButton = document.querySelector("[data-floating-pip-toggle]");
    if (pinButton) {
      pinButton.textContent = "Unpin window";
      pinButton.setAttribute("aria-label", "Unpin window");
    }
    const pinStatus = document.querySelector("[data-floating-status]");
    if (pinStatus) pinStatus.textContent = "Pinned above other windows. This popup remains available as a fallback.";
  } catch (error) {
    console.error("Could not pin the floating popup:", error);
    floatingPictureInPictureWindow = null;
    if (status) status.textContent = "The browser couldn't pin this popup. It remains usable as a regular window.";
    showToast("The browser couldn't pin this popup. It remains usable as a regular window.");
  }
}

function attachStickyNotePopupHandlers() {
  attachStickyNoteMenuDismissHandlers();
  attachStickyNoteEditorHandlers();
  document.querySelectorAll("[data-note-color-id]").forEach((button) => {
    button.addEventListener("click", () => updateStickyNoteColor(button.dataset.noteColorId, button.dataset.noteColor));
  });
  document.querySelectorAll("[data-note-custom-color]").forEach((input) => {
    input.addEventListener("input", () => updateStickyNoteColor(input.dataset.noteCustomColor, input.value));
  });
  document.getElementById("saved-note-pip-btn")?.addEventListener("click", toggleSavedNotePictureInPicture);
  document.querySelectorAll("[data-note-window-close]").forEach((button) => {
    button.addEventListener("click", closeStickyNoteWindow);
  });
}

function closeStickyNoteWindow() {
  if (window.opener && !window.opener.closed) {
    window.close();
    return;
  }
  const appUrl = new URL(window.location.href);
  appUrl.searchParams.delete("note");
  appUrl.hash = "";
  window.location.replace(appUrl.toString());
}

function returnToQuestifyFromPopup() {
  if (window.opener && !window.opener.closed) {
    window.opener.focus();
    window.close();
    return;
  }
  const appUrl = new URL(window.location.href);
  ["focus", "note", "timer", "session-note"].forEach((key) => appUrl.searchParams.delete(key));
  appUrl.hash = "";
  if (appUrl.href !== window.location.href) window.location.replace(appUrl.toString());
}

function renderStickyNoteCard(note) {
  const color = /^#[0-9a-f]{6}$/i.test(note.color || "") ? note.color : "#fff1a8";
  const confirmingDelete = confirmingNoteDeleteId === note.id;
  const isPinnedAboveWindows = isPictureInPictureItemPinned({ kind: "saved-note", id: note.id });
  return `
    <article class="sticky-note-card ${isPinnedAboveWindows ? "is-pinned" : ""}" data-note-card="${escapeAttribute(note.id)}" style="--lockin-note-color:${color};--lockin-note-ink:${getLockInNoteInk(color)}">
      <div class="sticky-note-card__header">
        <input id="note-title-${escapeAttribute(note.id)}" class="sticky-note-card__title" type="text" maxlength="80" value="${escapeAttribute(note.title)}" data-note-title="${escapeAttribute(note.id)}" aria-label="Note title">
        <span class="sticky-note-card__updated">${escapeHTML(formatRelativeTime(note.updatedAt))}</span>
        <button type="button" class="sticky-note-card__favorite-toggle ${note.favorite ? "is-favorite" : ""}" data-note-favorite="${escapeAttribute(note.id)}" aria-label="${note.favorite ? "Remove from" : "Add to"} favorites: ${escapeAttribute(note.title)}" aria-pressed="${Boolean(note.favorite)}" title="${note.favorite ? "Remove from favorites" : "Add to favorites"}">${note.favorite ? "★" : "☆"}</button>
      </div>
      <label class="sr-only" for="note-content-${escapeAttribute(note.id)}">Note content</label>
      ${renderStickyNoteContentEditor(note, `note-content-${note.id}`)}
      ${renderStickyNoteScreenshot(note)}
      <div class="sticky-note-card__actions">
        ${renderStickyNoteScreenshotButton(note.id)}
        <button type="button" class="btn-secondary btn-sm sticky-note-card__pin" data-note-pip="${escapeAttribute(note.id)}" aria-label="${isPinnedAboveWindows ? "Unpin note" : "Pin note above other windows"}">
          <span class="sticky-note-card__pin-label">${isPinnedAboveWindows ? "Unpin note" : "Pin note"}</span>
          <span class="sticky-note-card__pin-label-short" aria-hidden="true">${isPinnedAboveWindows ? "Unpin" : "Pin"}</span>
        </button>
        ${renderStickyNoteQuickFormatButtons(note.id)}
        ${renderStickyNoteMoreMenu(note.id, `
          <div class="sticky-note-card__colors" role="group" aria-label="Note color">
            ${LOCKIN_NOTE_COLORS.map(({ value, label }) => `
              <button type="button" class="lockin-note-swatch ${color === value ? "is-selected" : ""}" data-note-color-id="${escapeAttribute(note.id)}" data-note-color="${value}" aria-label="${label}" aria-pressed="${color === value}" style="--swatch-color:${value}"></button>
            `).join("")}
            <label class="lockin-sticky-note__custom">Custom<input type="color" value="${color}" data-note-custom-color="${escapeAttribute(note.id)}" aria-label="Choose a custom note color"></label>
          </div>
          <div class="sticky-note-card__menu-actions">
            ${getStickyNoteScreenshot(note) ? `<button type="button" class="btn-secondary btn-sm" data-note-screenshot-remove="${escapeAttribute(note.id)}">Remove screenshot</button>` : ""}
            ${confirmingDelete
              ? `<span class="sticky-note-card__confirm">Delete this note?</span>
                 <button type="button" class="btn-delete btn-sm" data-note-delete-confirm="${escapeAttribute(note.id)}">Delete</button>
                 <button type="button" class="btn-secondary btn-sm" data-note-delete-cancel>Keep</button>`
              : `<button type="button" class="btn-delete btn-sm" data-note-delete="${escapeAttribute(note.id)}">Delete note</button>`
            }
          </div>
        `, confirmingDelete, false)}
      </div>
    </article>
  `;
}

function attachStickyNotesHandlers() {
  attachStickyNoteMenuDismissHandlers();
  const createNote = () => {
    const now = new Date().toISOString();
    const note = {
      id: generateId(),
      title: "New note",
      content: "",
      contentHtml: "",
      screenshotDataUrl: "",
      color: getRandomLockInNoteColor(),
      favorite: false,
      createdAt: now,
      updatedAt: now,
    };
    state.notes.unshift(note);
    confirmingNoteDeleteId = null;
    saveState();
    renderView();
    document.querySelector(`[data-note-title="${note.id}"]`)?.focus();
  };
  document.getElementById("create-sticky-note")?.addEventListener("click", createNote);
  document.querySelector("[data-create-first-note]")?.addEventListener("click", createNote);

  attachStickyNoteEditorHandlers();

  document.querySelectorAll("[data-note-color-id]").forEach((button) => {
    button.addEventListener("click", () => updateStickyNoteColor(button.dataset.noteColorId, button.dataset.noteColor));
  });
  document.querySelectorAll("[data-note-custom-color]").forEach((input) => {
    input.addEventListener("input", () => updateStickyNoteColor(input.dataset.noteCustomColor, input.value));
  });
  document.querySelectorAll("[data-note-pip]").forEach((button) => {
    button.addEventListener("click", () => toggleSavedNotePictureInPicture(button.dataset.notePip));
  });
  document.querySelectorAll("[data-note-favorite]").forEach((button) => {
    button.addEventListener("click", () => {
      const note = state.notes.find((item) => item.id === button.dataset.noteFavorite);
      if (!note) return;
      note.favorite = !note.favorite;
      note.updatedAt = new Date().toISOString();
      saveState();
      renderView();
    });
  });
  document.querySelectorAll("[data-note-delete]").forEach((button) => {
    button.addEventListener("click", () => {
      confirmingNoteDeleteId = button.dataset.noteDelete;
      renderView();
    });
  });
  document.querySelectorAll("[data-note-delete-confirm]").forEach((button) => {
    button.addEventListener("click", () => {
      const id = button.dataset.noteDeleteConfirm;
      state.notes = state.notes.filter((note) => note.id !== id);
      removeItemFromAllFloatingPopups({ kind: "saved-note", id });
      closeSavedNotePictureInPicture(id);
      if (getFloatingWidget("note")?.id === id) setFloatingWidget("note", null);
      confirmingNoteDeleteId = null;
      saveState();
      renderView();
    });
  });
  document.querySelectorAll("[data-note-delete-cancel]").forEach((button) => {
    button.addEventListener("click", () => {
      confirmingNoteDeleteId = null;
      renderView();
    });
  });
}

function attachStickyNoteEditorHandlers(root = document) {
  root.querySelectorAll("[data-note-title], [data-note-content]").forEach((input) => {
    input.addEventListener("input", () => {
      const noteId = input.dataset.noteTitle || input.dataset.noteContent;
      const note = state.notes.find((item) => item.id === noteId);
      if (!note) return;
      if (input.hasAttribute("data-note-title")) note.title = input.value.slice(0, 80);
      else saveStickyNoteContent(note, input);
      note.updatedAt = new Date().toISOString();
      const card = input.closest("[data-note-card], [data-pip-saved-note]");
      const updatedLabel = card?.querySelector(".sticky-note-card__updated, .note-pip__updated");
      if (updatedLabel) updatedLabel.textContent = "just now";
      saveState();
      syncAppFloatingWidgetNote();
      if (input.hasAttribute("data-note-content")) syncStickyNotePopupEditor(note);
      syncSavedNotePictureInPicture();
    });
  });

  root.querySelectorAll("[data-note-format-id]").forEach((button) => {
    button.addEventListener("pointerdown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
      const command = button.dataset.noteFormat;
      const noteContainer = button.closest(
        "[data-note-card], .floating-tool-card--note, .note-pip, .sticky-note-card--window"
      );
      const editor = noteContainer?.querySelector(
        `[data-note-content="${CSS.escape(button.dataset.noteFormatId)}"]`
      );
      if (!editor || !STICKY_NOTE_FORMAT_COMMANDS.has(command)) return;
      const editorDocument = editor.ownerDocument;
      if (typeof editorDocument.execCommand !== "function") {
        showToast("Text formatting isn't available in this browser.");
        return;
      }
      editor.focus();
      try {
        if (!editorDocument.execCommand(command, false)) {
          showToast("Questify couldn't apply that text format.");
          return;
        }
      } catch (error) {
        console.error("Could not format sticky-note content:", error);
        showToast("Questify couldn't apply that text format.");
        return;
      }
      editor.dispatchEvent(new editorDocument.defaultView.Event("input", { bubbles: true }));
    });
  });

  root.querySelectorAll("[data-note-screenshot]").forEach((button) => {
    button.addEventListener("click", () => captureStickyNoteScreenshot(button.dataset.noteScreenshot));
  });
  root.querySelectorAll("[data-note-screenshot-remove]").forEach((button) => {
    button.addEventListener("click", () => removeStickyNoteScreenshot(button.dataset.noteScreenshotRemove));
  });
}

function updateStickyNoteColor(id, color) {
  if (!/^#[0-9a-f]{6}$/i.test(color)) return;
  const note = state.notes.find((item) => item.id === id);
  if (!note) return;
  note.color = color;
  note.updatedAt = new Date().toISOString();
  saveState();
  const card = [...document.querySelectorAll("[data-note-card]")]
    .find((element) => element.dataset.noteCard === id);
  if (card) {
    card.style.setProperty("--lockin-note-color", color);
    card.style.setProperty("--lockin-note-ink", getLockInNoteInk(color));
    card.querySelectorAll("[data-note-color-id]").forEach((button) => {
      const selected = button.dataset.noteColor === color;
      button.classList.toggle("is-selected", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
    const colorInput = card.querySelector("[data-note-custom-color]");
    if (colorInput) colorInput.value = color;
  }
  syncSavedNotePictureInPicture();
}

// -------------------------------------
// View registry
// -------------------------------------
const views = {
  consent: () => `
    <section class="consent-screen" aria-labelledby="consent-title">
      <div class="consent-card card">
        <img src="logo.svg" alt="Questify" class="consent-logo" width="64" height="64">
        <p class="dashboard-section__eyebrow">ONE LAST STEP</p>
        <h1 id="consent-title">Your data. Your choice.</h1>
        <p class="text-muted consent-intro">Your progress stays in this browser unless you explicitly pair devices. Plausible page analytics runs automatically; Google Tag Manager loads only after you accept the policies. Review the policies, then continue when you're ready.</p>
        <div class="consent-document-links">
          <a class="consent-document-link" href="privacy.html" target="_blank" rel="noopener">
            <span><strong>Privacy Policy</strong><small>What stays on your device and what analytics may process</small></span><span aria-hidden="true">↗</span>
          </a>
          <a class="consent-document-link" href="terms.html" target="_blank" rel="noopener">
            <span><strong>Terms of Service</strong><small>How Questify works and what to expect</small></span><span aria-hidden="true">↗</span>
          </a>
        </div>
        <form id="consent-form" novalidate>
          <label class="consent-check">
            <input type="checkbox" name="policies" required aria-describedby="consent-error" aria-invalid="false">
            <span>I agree to the <a href="privacy.html" target="_blank" rel="noopener">Privacy Policy</a> and <a href="terms.html" target="_blank" rel="noopener">Terms of Service</a>.</span>
          </label>
          <p class="consent-error" id="consent-error" role="alert" aria-live="assertive"></p>
          <button type="submit" class="btn">Agree and continue</button>
          <p class="consent-footnote">Both policies open in a new tab. Your choice is saved on this device.</p>
        </form>
      </div>
    </section>
  `,
  login: () => `
    <section class="login-screen" aria-labelledby="login-welcome-title">
      <div class="login-hero">
        <div class="login-hero__brand">
          <img src="logo.svg" alt="" aria-hidden="true" class="login-card__logo">
          <span>Questify</span>
        </div>
        <p class="dashboard-section__eyebrow">A PERSONAL HABIT TRACKER</p>
        <h1 id="login-welcome-title">Build a routine that feels like yours.</h1>
        <p class="login-hero__description">Track daily habits, take on challenges, earn XP, and build streaks at your pace.</p>
        <ol class="login-hero__steps" aria-label="How Questify works">
          <li><span>01</span><strong>Choose a habit</strong></li>
          <li><span>02</span><strong>Earn XP</strong></li>
          <li><span>03</span><strong>Build a streak</strong></li>
        </ol>
        <div class="login-hero__trust">
          <span aria-hidden="true">🔒</span>
          <span>No sign-up. Your progress stays here unless you pair another device.</span>
        </div>
        <a class="login-hero__about" href="about.html" target="_blank" rel="noopener">What is Questify? <span aria-hidden="true">↗</span></a>
      </div>
      <section class="login-card card" aria-labelledby="login-form-title">
        <p class="dashboard-section__eyebrow">MAKE THIS SPACE YOURS</p>
        <h2 id="login-form-title">Start with your name</h2>
        <p class="text-muted">We’ll use it to personalize your Questify space. You can change it later in Profile.</p>
        <form id="login-form" class="login-form" novalidate>
          <label for="login-name-input">Your display name</label>
          <input
            type="text"
            id="login-name-input"
            placeholder="Enter a display name"
            maxlength="${VALIDATION_RULES.userName.maxLength}"
            autocomplete="nickname"
            aria-required="true"
            aria-invalid="false"
            aria-describedby="login-name-hint login-error"
            required
          />
          <p class="login-form__hint text-muted" id="login-name-hint">Up to ${VALIDATION_RULES.userName.maxLength} characters. No sign-up or account required.</p>
          <p class="error-text" id="login-error" role="alert" aria-live="polite" aria-atomic="true"></p>
          <button type="submit" class="btn">Start My Streak</button>
        </form>
      </section>
    </section>
  `,
  notes: () => renderStickyNotesPage(),
  sync: () => window.DeviceSync?.renderPage() || `<section class="device-sync"><h2>Sync Devices</h2><p>Device sync is unavailable in this browser.</p></section>`,
  lockin: () => `
    <section class="view-heading">
      <div>
        <p class="dashboard-section__eyebrow">FOCUS ON ONE THING</p>
        <h2>Lock In</h2>
      </div>
    </section>
    ${renderLockInPanel()}
  `,
  dashboard: () => {
    const dashboardWeekDates = getConfiguredWeekDates();
    const weekDateFormatter = new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
    });
    const weekStartLabel = weekDateFormatter.format(new Date(`${dashboardWeekDates[0]}T00:00:00`));
    const weekEndLabel = weekDateFormatter.format(new Date(`${dashboardWeekDates[6]}T00:00:00`));
    const weekStartPreferenceLabel = state.preferences.weekStart === "monday" ? "Monday" : "Sunday";
    return `
    <section class="dashboard-hero">
      <div class="dashboard-greeting">
        <p class="dashboard-greeting__date">${new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" }).format(new Date())}</p>
        <h2>Your day, in focus</h2>
      </div>
      <div class="dashboard-level-chip" aria-label="Level ${state.user.level}">
        <span>Level</span>
        <strong>${state.user.level}</strong>
      </div>
    </section>

    ${renderDashboardHabitsCard()}

    ${renderResumeLockInBanner()}

    <section class="dashboard-section" aria-labelledby="dashboard-today-title">
      <div class="dashboard-section__heading">
        <div>
          <h3 id="dashboard-today-title">Daily progress</h3>
        </div>
      </div>
      <div class="dashboard-overview-grid">
        <section class="card dashboard-progress-panel" aria-label="Daily goal">
          ${renderTodaySummaryCard()}
        </section>
      </div>
    </section>

    ${(() => {
      const overdue = getOverdueChallenges();
      const dueToday = getDueTodayChallenges();
      const undoneCount = overdue.length + dueToday.length;

      if (undoneCount === 0) {
        return "";
      }

      const overdueSection =
        overdue.length > 0
          ? `
            <h4 class="dashboard-subsection-title dashboard-subsection-title--overdue">${renderAppIcon("alert")} Overdue (${overdue.length})</h4>
            <div id="dashboard-overdue-list" class="challenge-list">
              ${overdue.map((challenge) => renderChallengeCard(challenge, { showEdit: false })).join("")}
            </div>
          `
          : "";

      const dueTodaySection =
        dueToday.length > 0
          ? `
            <h4 class="dashboard-subsection-title">Due Today (${dueToday.length})</h4>
            <div id="dashboard-due-today-list" class="challenge-list">
              ${dueToday.map((challenge) => renderChallengeCard(challenge, { showEdit: false })).join("")}
            </div>
          `
          : "";

      return `
        <section class="dashboard-section dashboard-due-section" aria-labelledby="dashboard-due-title">
          <div class="dashboard-section__heading dashboard-due-section__heading">
            <div>
              <p class="dashboard-section__eyebrow">KEEP YOUR MOMENTUM</p>
              <h3 id="dashboard-due-title">Challenges to tackle</h3>
            </div>
            <button type="button" class="btn-secondary btn-sm" data-navigate="challenges">All challenges</button>
          </div>
          ${overdueSection}
          ${dueTodaySection}
        </section>
      `;
    })()}

    <button type="button" class="dashboard-challenge-fab" id="dashboard-challenge-fab" aria-label="Add a challenge" title="Add challenge · drag to reposition" aria-haspopup="dialog" aria-controls="dashboard-quick-add-dialog">
      <span class="dashboard-challenge-fab__icon" aria-hidden="true">+</span>
      <span class="dashboard-challenge-fab__grip" aria-hidden="true"></span>
      <span class="dashboard-challenge-fab__label" aria-hidden="true">New challenge</span>
    </button>
    <dialog class="dashboard-quick-add-dialog" id="dashboard-quick-add-dialog" aria-labelledby="quick-add-title">
      <form id="quick-add-form" class="quick-add-form" novalidate>
        <div class="quick-add-form__heading">
          <div class="quick-add-form__hero">
            <img class="quick-add-form__hero-icon" src="logo.svg" alt="" aria-hidden="true" width="44" height="44">
            <div>
              <p class="quick-add-form__eyebrow">QUICK QUEST</p>
              <h2 class="quick-add-form__label" id="quick-add-title">Make a small win happen</h2>
            </div>
          </div>
          <button type="button" class="quick-add-form__close" data-close-quick-add aria-label="Close dialog">×</button>
        </div>
        <p class="quick-add-form__intro">Pick one doable step. You can make it bigger later.</p>
        <div class="quick-add-form__suggestions" role="group" aria-label="Quick challenge ideas">
          <button type="button" data-quick-challenge-suggestion="Read for 5 minutes">Read 5 min</button>
          <button type="button" data-quick-challenge-suggestion="Take a short walk">Take a walk</button>
          <button type="button" data-quick-challenge-suggestion="Plan tomorrow">Plan tomorrow</button>
        </div>
        <div class="quick-add-form__controls">
          <input
            type="text"
            id="quick-add-input"
            placeholder="Or write your own small win…"
            autocomplete="off"
            maxlength="${VALIDATION_RULES.challengeTitle.maxLength}"
            aria-label="Challenge name"
            aria-describedby="quick-add-error"
          />
          <label class="sr-only" for="quick-add-recurrence">Repeat schedule</label>
          <select id="quick-add-recurrence" class="date-input quick-add-form__repeat">
            ${Object.entries(RECURRENCE_CONFIG).map(([id, config]) => `<option value="${id}">${config.label}</option>`).join("")}
          </select>
          <button type="submit" class="btn">Add challenge</button>
        </div>
        <p class="error-text" id="quick-add-error" role="alert" aria-live="polite"></p>
        <button type="button" class="quick-add-form__full-setup" data-navigate="challenges">Build a full challenge <span aria-hidden="true">→</span></button>
      </form>
    </dialog>

    <div class="dashboard-progress">
      <div class="dashboard-progress__content">
        <section class="dashboard-section" aria-label="Progress and weekly activity">
          <div class="dashboard-insights-grid" aria-label="Weekly progress">
            <div class="card dashboard-activity-card">
              <div class="dashboard-card-heading">
                <div>
                  <h4>This week</h4>
                  <p class="text-muted">
                    ${weekStartLabel} – ${weekEndLabel} · Starts ${weekStartPreferenceLabel}
                  </p>
                </div>
              </div>
              ${renderActivityStrip()}
              ${(() => {
                const summary = getConfiguredWeekHabitSummary();
                if (!summary.hasHabits) return "";
                const change = getRelativeCompletionChange(summary.current, summary.previous);
                const deltaClass = change === null || change > 0
                  ? "is-up"
                  : change < 0 ? "is-down" : "";
                const comparison = change === null
                  ? `Up from 0% last week · ${formatPercentage(summary.current.percent)}% this week`
                  : change === 0
                  ? "Holding steady vs the previous week"
                  : `${change > 0 ? "↑" : "↓"} ${formatPercentage(Math.abs(change))}% ${change > 0 ? "higher" : "lower"} vs the previous week`;
                return `
                  <div class="habit-rhythm-summary">
                    <div class="habit-rhythm-summary__heading">
                      <strong>${formatPercentage(summary.current.percent)}%</strong>
                      <span>${summary.current.completed}/${summary.current.expected} check-ins · ${summary.current.activeDays}/7 active days</span>
                    </div>
                    <div class="habit-progress-track" role="progressbar" aria-label="Habit completion this week: ${summary.current.completed} of ${summary.current.expected} possible check-ins" aria-valuenow="${summary.current.percent}" aria-valuemin="0" aria-valuemax="100"><span style="width:${summary.current.percent}%"></span></div>
                    <p class="week-comparison-delta ${deltaClass}">${comparison}</p>
                  </div>
                `;
              })()}
            </div>
          </div>
          <div class="dashboard-bottom-insights-grid" aria-label="Weekly activity by category and recent badges">
            <div class="card dashboard-category-card">
              <div class="dashboard-card-heading">
                <div>
                  <h4>Weekly activity by category</h4>
                </div>
                <span class="dashboard-card-heading__icon" aria-hidden="true">◒</span>
              </div>
              ${renderCategoryBalanceCards()}
            </div>
            <div class="dashboard-badges-card">
              <div class="dashboard-card-heading">
                <div>
                  <h4>Recent badges</h4>
                </div>
                <span class="dashboard-card-heading__icon" aria-hidden="true">${renderAppIcon("award")}</span>
              </div>
              <div class="badge-preview-strip">
                ${
                  state.unlockedBadgeIds.length === 0
                    ? `<p class="text-muted">No badges yet. Log a habit or complete a challenge to earn your first one.</p>`
                    : state.unlockedBadgeIds
                        .slice(-3)
                        .reverse()
                        .map((badgeId) => {
                          const badge = BADGES.find((b) => b.id === badgeId);
                          if (!badge) return "";
                          return `
                            <div class="card badge-card is-unlocked">
                              <div class="badge-card__icon">${renderBadgeIcon(badge)}</div>
                              <div class="badge-card__name">${badge.name}</div>
                            </div>
                          `;
                        })
                        .join("")
                }
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  `;
  },
  challenges: () => {
    const regularChallengeCount = state.challenges.filter((challenge) => !challenge.isLockIn).length;
    const showChallengeFilters = regularChallengeCount > 2;
    if (!showChallengeFilters) {
      statusFilter = "all";
      dueFilter = "all";
      searchQuery = "";
    }
    return `
    <section class="view-heading">
      <div>
        <p class="dashboard-section__eyebrow">PLAN YOUR NEXT WIN</p>
        <h2>Challenges</h2>
      </div>
    </section>

    <section class="challenge-composer" aria-labelledby="challenge-composer-title">
      <div class="challenge-composer__heading">
        <div>
          <p class="dashboard-section__eyebrow">MAKE IT ACTIONABLE</p>
          <h3 id="challenge-composer-title">Create a challenge</h3>
          <p>Set a date, then choose one-time, daily, or weekly. Repeating challenges renew when completed.</p>
        </div>
      </div>
      <form id="add-challenge-form" class="add-challenge-form" novalidate>
        <label class="challenge-form-field challenge-form-field--title" for="add-challenge-input">
          <span>Challenge name <small class="char-counter" id="add-challenge-counter">0/50</small></span>
          <input
            type="text"
            id="add-challenge-input"
            placeholder="e.g. Read for 20 minutes"
            autocomplete="off"
            maxlength="${VALIDATION_RULES.challengeTitle.maxLength}"
            aria-required="true"
            aria-describedby="add-challenge-error"
          />
        </label>
        <div class="challenge-form-options">
          <label class="challenge-form-field" for="add-challenge-difficulty">
            <span>Difficulty</span>
            <select id="add-challenge-difficulty" class="difficulty-select">
              ${Object.entries(DIFFICULTY_CONFIG)
                .map(([id, config]) => `<option value="${id}">${config.label} · ${config.xpValue} XP</option>`)
                .join("")}
            </select>
          </label>
          <label class="challenge-form-field" for="add-challenge-category">
            <span>Category</span>
            <select id="add-challenge-category" class="difficulty-select">
              ${Object.entries(CATEGORY_CONFIG)
                .filter(([id]) => id !== "lockin")
                .map(([id, cfg]) => `<option value="${id}">${cfg.label}</option>`)
                .join("")}
            </select>
          </label>
          <label class="challenge-form-field" for="add-challenge-recurrence">
            <span>Repeat</span>
            <select id="add-challenge-recurrence" class="difficulty-select">
              ${Object.entries(RECURRENCE_CONFIG)
                .map(([id, cfg]) => `<option value="${id}">${cfg.label}</option>`)
                .join("")}
            </select>
          </label>
          <label class="challenge-form-field" for="add-challenge-date">
            <span>Due date</span>
            <input
              type="date"
              id="add-challenge-date"
              class="date-input"
              value="${getTodayDateString()}"
            />
          </label>
          <button type="submit" class="btn challenge-form-submit">Add challenge</button>
        </div>
        <p class="error-text" id="add-challenge-error" role="alert" aria-live="polite"></p>
      </form>
    </section>

    ${showChallengeFilters ? `<div class="filter-bar">
      <label for="search-input" class="sr-only">Search challenges</label>
      <input
        type="text"
        id="search-input"
        class="search-input"
        placeholder="Search challenges..."
        autocomplete="off"
        value="${escapeHTML(searchQuery)}"
      />
      <div class="filter-buttons" role="group" aria-label="Filter by status">
        <button class="filter-btn ${statusFilter === "all" ? "is-active" : ""}" data-filter="all">All</button>
        <button class="filter-btn ${statusFilter === "active" ? "is-active" : ""}" data-filter="active">Active</button>
        <button class="filter-btn ${statusFilter === "completed" ? "is-active" : ""}" data-filter="completed">Completed</button>
        <button class="filter-btn ${statusFilter === "archived" ? "is-active" : ""}" data-filter="archived">Archived</button>
      </div>
      <div class="filter-buttons" role="group" aria-label="Filter by due date">
        <button class="filter-btn ${dueFilter === "all" ? "is-active" : ""}" data-due-filter="all">All Dates</button>
        <button class="filter-btn ${dueFilter === "today" ? "is-active" : ""}" data-due-filter="today">Today</button>
        <button class="filter-btn ${dueFilter === "week" ? "is-active" : ""}" data-due-filter="week">This Week</button>
      </div>
    </div>` : ""}

    <div id="challenge-list" class="challenge-list">
      ${(() => {
        const filtered = showChallengeFilters
          ? getFilteredChallenges()
          : state.challenges.filter((challenge) => !challenge.isLockIn);

        if (regularChallengeCount === 0) {
          return `<p class="empty-state text-muted">No challenges yet. Add your first one above.</p>`;
        }

        if (filtered.length === 0) {
          return `<p class="empty-state text-muted">No challenges match your search/filter.</p>`;
        }

        return filtered.map(renderChallengeCard).join("");
      })()}
    </div>
  `;
  },
  calendar: () => {
    const monthDisclosure = getMobileDisclosureAttributes("calendar-month-insights");
    return `
    <section class="view-heading calendar-view-heading">
      <div>
        <p class="dashboard-section__eyebrow">YOUR HABIT HISTORY</p>
        <h2>Calendar</h2>
      </div>
      <div class="calendar-mode-switch" role="group" aria-label="Calendar view">
        ${[["year", "Year"], ["month", "Month"], ["week", "Week"], ["day", "Day"]].map(([mode, label]) => `
          <button type="button" data-calendar-mode="${mode}" class="${calendarViewMode === mode ? "is-active" : ""}" aria-pressed="${calendarViewMode === mode}">${label}</button>
        `).join("")}
      </div>
    </section>

    ${calendarViewMode === "year"
      ? renderCalendarYear()
      : calendarViewMode === "month"
      ? `<div class="calendar-month-layout">
          <section class="card calendar-month-view" aria-label="Monthly habit calendar">${renderCalendarGrid()}</section>
          <details class="calendar-month-insights-disclosure" ${monthDisclosure}>
            <summary class="mobile-disclosure-summary">
              <span><strong>Month at a glance</strong><small>Totals, active days, and your best day</small></span>
              <span class="mobile-disclosure-summary__value">Monthly insights</span>
            </summary>
            ${renderCalendarMonthInsights()}
          </details>
        </div>`
      : calendarViewMode === "week"
      ? renderWeeklyView()
      : ""}
    ${calendarViewMode === "day" ? renderCalendarDayDetails(calendarSelectedDate) : ""}
  `;
  },
  habits: () => renderHabitTracker(),
  badges: () => {
    const easyBadges = sortBadgesByDifficulty(BADGES.filter((b) => b.tier === "easy"));
    const mediumBadges = sortBadgesByDifficulty(BADGES.filter((b) => b.tier === "medium"));
    const hardBadges = sortBadgesByDifficulty(BADGES.filter((b) => b.tier === "hard"));
    const unlockedCount = state.unlockedBadgeIds.length;
    const filter = badgeFilter || "all";
    const allBadges = [...easyBadges, ...mediumBadges, ...hardBadges];
    const unlockedBadges = allBadges.filter((badge) => state.unlockedBadgeIds.includes(badge.id));
    const lockedBadges = allBadges.filter((badge) => !state.unlockedBadgeIds.includes(badge.id));
    const visibleBadges = filter === "unlocked"
      ? unlockedBadges
      : filter === "next"
      ? lockedBadges.slice(0, 6)
      : allBadges;
    const tiers = [
      ["easy", "Easy", easyBadges],
      ["medium", "Medium", mediumBadges],
      ["hard", "Hard", hardBadges],
    ];

    const renderBadgeGrid = (badgeList) => `
      <div class="badge-grid">
        ${badgeList
          .map((badge) => {
            const isUnlocked = state.unlockedBadgeIds.includes(badge.id);
            return `
              <div class="card badge-card ${isUnlocked ? "is-unlocked" : "is-locked"}">
                <div class="badge-card__icon">${renderBadgeIcon(badge)}</div>
                <div class="badge-card__name">${badge.name}</div>
                <div class="badge-card__desc text-muted">${badge.description}</div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;

    return `
      <section class="badges-view" aria-labelledby="badges-view-title">
        <header class="badges-view__header">
          <div>
            <p class="dashboard-section__eyebrow">MILESTONES &amp; MOMENTUM</p>
            <h2 id="badges-view-title">Badges</h2>
          </div>
          <p class="badge-progress-summary">${unlockedCount} / ${BADGES.length} unlocked</p>
        </header>
        <div class="badge-filters" role="group" aria-label="Filter badges">
          ${[
            ["unlocked", "Unlocked"],
            ["next", "Next"],
            ["all", "All"],
          ].map(([value, label]) => `
            <button type="button" class="badge-filter ${filter === value ? "is-active" : ""}" data-badge-filter="${value}" aria-pressed="${filter === value}">${label}</button>
          `).join("")}
        </div>
        <p class="badge-filter-hint">${filter === "next"
          ? `Showing the next ${visibleBadges.length} locked milestones, from easiest upward.`
          : filter === "unlocked"
          ? "Your earned milestones."
          : `All ${BADGES.length} milestones, grouped by effort.`}</p>
        ${visibleBadges.length ? tiers.map(([tier, label, badgeList]) => {
          const filteredBadges = badgeList.filter((badge) =>
            visibleBadges.some((visibleBadge) => visibleBadge.id === badge.id)
          );
          if (!filteredBadges.length) return "";
          const earnedInTier = badgeList.filter((badge) => state.unlockedBadgeIds.includes(badge.id)).length;
          return `
            <section class="badge-tier-section" aria-labelledby="badge-tier-${tier}-title">
              <div class="badge-tier-section__header">
                <h3 id="badge-tier-${tier}-title">${label}</h3>
                <p>${earnedInTier} of ${badgeList.length} earned &middot; ${filteredBadges.length} shown</p>
              </div>
              ${renderBadgeGrid(filteredBadges)}
            </section>
          `;
        }).join("") : `<p class="empty-state text-muted">${filter === "unlocked" ? "No badges unlocked yet. Check in a habit or complete a challenge to earn your first." : "All badges unlocked. You’ve completed every milestone."}</p>`}
      </section>
    `;
  },
  profile: () => {
    const weeklyActivity = getCurrentWeekActivitySummary();
    const weekStartPreferenceLabel = state.preferences.weekStart === "monday" ? "Monday" : "Sunday";
    const weekStartLabel = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
      .format(new Date(`${weeklyActivity.weekStart}T00:00:00`));
    const weekEndLabel = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
      .format(new Date(`${weeklyActivity.weekEnd}T00:00:00`));
    const bestDayLabel = weeklyActivity.bestDay
      ? new Intl.DateTimeFormat(undefined, {
          weekday: "short",
          month: "short",
          day: "numeric",
          year: "numeric",
        }).format(
          new Date(`${weeklyActivity.bestDay.date}T00:00:00`)
        )
      : "";
    return `
      <div class="profile-header">
        <h2>Profile</h2>
      </div>

      <div class="card profile-card">
        ${
          isEditingName
            ? `
          <form id="edit-name-form" class="edit-name-form" novalidate>
            <label for="edit-name-input" class="sr-only">Your name</label>
            <input
              type="text"
              id="edit-name-input"
              value="${escapeHTML(state.user.name)}"
              autocomplete="off"
              aria-required="true"
            />
            <button type="submit" class="btn">Save</button>
          </form>
          <p class="error-text" id="edit-name-error"></p>
        `
            : `
          <div class="profile-header">
            <h3>${escapeHTML(state.user.name)}</h3>
            <button class="btn-secondary" id="edit-name-btn">Edit Name</button>
          </div>
        `
        }

        <div class="profile-stats">
          <div class="stat-card">
            <div class="stat-value">${state.user.level}</div>
            <div class="stat-label text-muted">Level</div>
          </div>
          <div class="stat-card">
            <div class="stat-value">${state.user.streak}</div>
            <div class="stat-label text-muted">Day streak</div>
          </div>
          <div class="stat-card">
            <div class="stat-value">${getTotalWins()}</div>
            <div class="stat-label text-muted">Total wins</div>
            <small class="profile-stat-detail">Habits + challenges</small>
          </div>
          <div class="stat-card">
            <div class="stat-value">${state.unlockedBadgeIds.length} / ${BADGES.length}</div>
            <div class="stat-label text-muted">Badges earned</div>
          </div>
        </div>

        ${renderXpBar()}
      </div>

      <section class="profile-progress-section" aria-labelledby="profile-progress-title">
        <div class="profile-weekly-activity card">
          <div class="profile-weekly-activity__heading">
            <div>
              <p class="dashboard-section__eyebrow">YOUR MOMENTUM</p>
              <h3 id="profile-progress-title">Your week</h3>
              <p>${weekStartLabel} – ${weekEndLabel} · Starts ${weekStartPreferenceLabel}</p>
            </div>
            <div class="profile-weekly-activity__total" aria-label="${weeklyActivity.totalWins} wins from ${weekStartLabel} to ${weekEndLabel}">
              <strong>${weeklyActivity.totalWins}</strong>
              <span>${weeklyActivity.totalWins === 1 ? "win" : "wins"}</span>
            </div>
          </div>
          <div class="profile-weekly-activity__context" aria-label="Weekly activity summary">
            <span><strong>${weeklyActivity.habitWins}</strong> habit check-ins</span>
            <span><strong>${weeklyActivity.challengeWins}</strong> challenge wins</span>
            <span><strong>${weeklyActivity.activeDays}/7</strong> active days</span>
            ${bestDayLabel ? `<button type="button" class="profile-best-day-link" data-profile-best-day="${weeklyActivity.bestDay.date}" aria-label="View ${escapeAttribute(bestDayLabel)}, your best day">Best day: <strong>${escapeHTML(bestDayLabel)}</strong></button>` : ""}
          </div>
          ${renderProfileWeeklyActivity(weeklyActivity)}
        </div>
      </section>

      ${renderProfileMonthlySummary()}
    `;
  },
  settings: () => `
    <h2>Settings</h2>
    <p class="settings-intro">Make Questify feel right for you. Your choices are saved on this device.</p>
    <aside class="settings-desktop-note">
      <strong>Best on a larger screen</strong>
      <span>Desktop or laptop is best for full planning and review. Mobile is supported for quick check-ins.</span>
    </aside>

    ${renderInstallSection()}

    <section class="settings-section card navigation-preferences" aria-labelledby="navigation-preferences-title">
      <div class="settings-card-heading">
        <h3 id="navigation-preferences-title">Navigation preferences</h3>
        <p class="text-muted">Choose how Questify navigation is arranged on this device. Auto adapts to your screen until you choose a layout.</p>
      </div>
      <div class="navigation-choice-grid" role="group" aria-label="Navigation layout">
        ${[
          ["auto", "Auto", "Adapts to screen size", "↔"],
          ["sidebar", "Sidebar", "Navigation beside your work", "☷"],
          ["bottom", "Bottom Bar", "Navigation along the bottom", "▱"],
        ].map(([mode, label, description, glyph]) => `
          <button type="button" class="navigation-choice ${state.preferences.navigationMode === mode ? "is-selected" : ""}" data-navigation-mode="${mode}" aria-pressed="${state.preferences.navigationMode === mode}">
            <span class="navigation-choice__preview navigation-choice__preview--${mode}" aria-hidden="true"><span>${glyph}</span><i></i><i></i><i></i></span>
            <strong>${label}</strong>
            <small>${description}</small>
            ${mode === "auto" ? `<small class="navigation-choice__hint">Recommended</small>` : ""}
          </button>
        `).join("")}
      </div>
    </section>

    <div class="settings-section card settings-update-card">
      <div class="settings-row">
        <div>
          <div>Update Questify</div>
          <div class="text-muted">Check for a newer deployment. Questify will ask before installing it.</div>
        </div>
        <button id="update-app-btn" class="btn btn-sm" type="button">Check for updates</button>
      </div>
      <p id="update-app-status" class="settings-update-status text-muted" role="status" aria-live="polite">Check for updates to see whether you have the latest version.</p>
    </div>

    <section class="settings-section card" aria-labelledby="data-backup-title">
      <div class="settings-card-heading">
        <h3 id="data-backup-title">Import &amp; export data</h3>
        <p class="text-muted">Export all your Questify progress to a JSON file for safekeeping or transfer. Importing a file replaces the data on this device.</p>
      </div>
      <div class="settings-row settings-data-actions">
        <button type="button" class="btn btn-sm" id="export-data-btn"><span aria-hidden="true">↓</span> Export all data</button>
        <button type="button" class="btn-secondary btn-sm" id="import-data-btn">Import data</button>
        <button type="button" class="btn-secondary btn-sm" id="settings-sync-devices-btn">${renderAppIcon("repeat")} Sync devices</button>
        <input type="file" id="import-data-file" accept=".json,application/json" hidden>
      </div>
      <p id="data-backup-status" class="text-muted" role="status" aria-live="polite"></p>
    </section>

    <section class="settings-section card" aria-labelledby="appearance-preferences-title">
      <div class="settings-card-heading">
        <h3 id="appearance-preferences-title">Appearance</h3>
        <p class="text-muted">Choose the typeface and text size that feel comfortable.</p>
      </div>
      <div class="settings-row settings-row--select">
        <div>
          <label for="font-family-choice">Font family</label>
          <div class="text-muted">Choose a typeface for Questify.</div>
        </div>
        <select id="font-family-choice" class="date-input settings-preference-select">
          <option value="theme" ${state.preferences.fontFamily === "theme" ? "selected" : ""}>Theme default</option>
          <option value="system" ${state.preferences.fontFamily === "system" ? "selected" : ""}>System</option>
          <option value="rounded" ${state.preferences.fontFamily === "rounded" ? "selected" : ""}>Rounded</option>
          <option value="serif" ${state.preferences.fontFamily === "serif" ? "selected" : ""}>Serif</option>
        </select>
      </div>
      <div class="settings-row settings-row--select">
        <div>
          <label for="text-size-choice">Text size</label>
          <div class="text-muted">Adjust text size across the app.</div>
        </div>
        <select id="text-size-choice" class="date-input settings-preference-select">
          <option value="small" ${state.preferences.textSize === "small" ? "selected" : ""}>Small</option>
          <option value="standard" ${state.preferences.textSize === "standard" ? "selected" : ""}>Standard</option>
          <option value="large" ${state.preferences.textSize === "large" ? "selected" : ""}>Large</option>
        </select>
      </div>
    </section>

    <section class="settings-section card" aria-labelledby="calendar-checkin-preferences-title">
      <div class="settings-card-heading">
        <h3 id="calendar-checkin-preferences-title">Calendar &amp; check-ins</h3>
        <p class="text-muted">Set your week layout and past check-in access.</p>
      </div>
      <div class="settings-row settings-row--select">
        <div>
          <label for="week-start-choice">Week starts on</label>
          <div class="text-muted">Used in calendars and weekly summaries.</div>
        </div>
        <select id="week-start-choice" class="date-input settings-preference-select">
          <option value="sunday" ${state.preferences.weekStart === "sunday" ? "selected" : ""}>Sunday</option>
          <option value="monday" ${state.preferences.weekStart === "monday" ? "selected" : ""}>Monday</option>
        </select>
      </div>
      <div class="settings-row">
        <div>
          <strong>Edit past habits</strong>
          <div class="text-muted">Allow check-ins to be changed on earlier dates.</div>
        </div>
        <div
          id="allow-past-habit-edits-switch"
          class="theme-switch ${state.preferences.allowPastHabitEdits ? "is-on" : ""}"
          role="switch"
          aria-checked="${state.preferences.allowPastHabitEdits}"
          aria-label="Edit past habits"
          tabindex="0"
        ><div class="theme-switch__knob"></div></div>
      </div>
    </section>

    <section class="settings-section card settings-theme-card" aria-labelledby="theme-picker-title">
      <div class="settings-card-heading">
        <h3 id="theme-picker-title">Choose your look</h3>
        <p class="text-muted">Six complete styles, each with its own typography and visual mood. Saved on this device.</p>
      </div>
      <div class="theme-picker" role="group" aria-label="Color themes">
        ${APP_THEMES.map((theme) => `
          <button
            class="theme-option ${state.preferences.theme === theme.id ? "is-selected" : ""}"
            type="button"
            data-theme-choice="${theme.id}"
            aria-pressed="${state.preferences.theme === theme.id}"
          >
            <span class="theme-option__preview" aria-hidden="true">
              <i style="background-color: ${theme.swatches[0]}"></i>
              <i style="background-color: ${theme.swatches[1]}"></i>
              <i style="background-color: ${theme.swatches[2]}"></i>
            </span>
            <span class="theme-option__copy">
              <span class="theme-option__name">${theme.name}</span>
              <span class="theme-option__description">${theme.description}</span>
            </span>
          </button>
        `).join("")}
      </div>
    </section>

    <section class="settings-section card settings-goal-card" aria-labelledby="daily-goal-settings-title">
      <div class="settings-card-heading">
        <h3 id="daily-goal-settings-title" tabindex="-1">Daily goal</h3>
        <p class="text-muted">Each completed habit check-in, challenge, or Lock In counts as one action toward this daily target.</p>
      </div>
      <div class="settings-row">
        <div>
          <label for="daily-goal-input">Actions per day</label>
        </div>
        <input
          type="number"
          id="daily-goal-input"
          class="date-input weekly-goal-input"
          min="1"
          max="20"
          value="${state.user.dailyGoal}"
        />
      </div>
    </section>

    <section class="settings-section card" aria-labelledby="settings-feedback-title">
      <div class="settings-card-heading">
        <h3 id="settings-feedback-title">Notifications &amp; feedback</h3>
        <p class="text-muted">When browser permission is allowed, timer and break alerts can appear as system notifications while Questify is running, even if another app is in front. Timer alerts after Questify is fully closed need a push server, which is not configured.</p>
      </div>
      <div class="settings-row">
        <div>
          <div>Sound Effects</div>
          <div class="text-muted">Play a short sound on completions and badge unlocks</div>
        </div>
        <div
          id="sound-switch"
          class="theme-switch ${state.preferences.soundEnabled ? "is-on" : ""}"
          role="switch"
          aria-checked="${state.preferences.soundEnabled}"
          aria-label="Toggle sound effects"
          tabindex="0"
        >
          <div class="theme-switch__knob"></div>
        </div>
      </div>
      <div class="settings-row">
        <div>
          <div>Haptic Feedback</div>
          <div class="text-muted">Vibrate on completions and badge unlocks (mobile only)</div>
        </div>
        <div
          id="haptics-switch"
          class="theme-switch ${state.preferences.hapticsEnabled ? "is-on" : ""}"
          role="switch"
          aria-checked="${state.preferences.hapticsEnabled}"
          aria-label="Toggle haptic feedback"
          tabindex="0"
        >
          <div class="theme-switch__knob"></div>
        </div>
      </div>
      <div class="settings-row">
        <div>
          <div>Daily challenge reminders</div>
          <div class="text-muted">${getReminderPermissionMessage()}</div>
          <div class="text-muted">${state.preferences.remindersBackgroundEnabled
            ? "Background daily reminders are best-effort and controlled by the browser. Lock In timer alerts require Questify to remain open."
            : "Daily reminders appear when Questify opens. Lock In timer alerts require Questify to remain open."}</div>
        </div>
        <div
          id="reminders-switch"
          class="theme-switch ${state.preferences.remindersEnabled ? "is-on" : ""}"
          role="switch"
          aria-checked="${state.preferences.remindersEnabled}"
          aria-label="Toggle daily reminders"
          tabindex="0"
        >
          <div class="theme-switch__knob"></div>
        </div>
      </div>
      <div class="settings-row">
        <div>
          <div>Automatic Lock In breaks</div>
          <div class="text-muted">On by default. Scheduled breaks start automatically; turning this off also skips scheduled breaks in active sessions. Manual breaks remain available.</div>
        </div>
        <div
          id="automatic-lockin-breaks-switch"
          class="theme-switch ${state.preferences.automaticLockInBreaksEnabled ? "is-on" : ""}"
          role="switch"
          aria-checked="${state.preferences.automaticLockInBreaksEnabled}"
          aria-label="Enable automatic Lock In breaks"
          tabindex="0"
        >
          <div class="theme-switch__knob"></div>
        </div>
      </div>
      <div class="settings-row">
        <div>
          <div>Mute Questify notifications</div>
          <div class="text-muted">Mutes routine in-app alerts and daily reminders. Timer and break milestone alerts still appear.</div>
        </div>
        <div
          id="block-notifications-switch"
          class="theme-switch ${state.preferences.blockNotificationsDuringLockIn ? "is-on" : ""}"
          role="switch"
          aria-checked="${state.preferences.blockNotificationsDuringLockIn}"
          aria-label="Mute Questify notifications during Lock In"
          tabindex="0"
        >
          <div class="theme-switch__knob"></div>
        </div>
      </div>
      </section>

      <section class="settings-section card settings-privacy-card" aria-labelledby="settings-privacy-title">
        <div>
          <h3 id="settings-privacy-title">Your privacy</h3>
          <p class="text-muted">Habits, challenges, and progress stay in this browser. Read what Questify stores and how browser notifications work.</p>
        </div>
        <div class="settings-legal-links">
          <a class="btn-secondary btn-sm settings-privacy-link" href="privacy.html">Privacy policy</a>
          <a class="btn-secondary btn-sm settings-privacy-link" href="terms.html">Terms of Service</a>
        </div>
      </section>

    <section class="settings-section card tour-replay-card" aria-labelledby="tour-replay-title">
      <div>
        <h3 id="tour-replay-title">Product walkthrough</h3>
        <p class="text-muted">Tour daily habit check-ins, Calendar, Lock In, Sticky Notes, badges, Profile, and data backups.</p>
      </div>
      <button type="button" id="replay-tour-btn" class="btn-secondary btn-sm">Replay tour</button>
    </section>

    <div class="settings-section card settings-data-loss-card">
      <div class="settings-row settings-data-loss-card__row">
        <div>
          <div>Reset All Data</div>
          <div class="text-muted">Erases this browser's habits, challenges, XP, badges, and streak. Your name is kept; other paired devices keep their data.</div>
        </div>
        ${
          !isConfirmingReset
            ? `<button id="reset-data-btn" class="btn-danger btn-sm">Reset</button>`
            : ""
        }
      </div>
      ${
        isConfirmingReset
          ? `
        <div class="confirm-inline" role="alertdialog" aria-labelledby="reset-data-confirm-title">
          <strong id="reset-data-confirm-title">Reset all Questify data?</strong>
          <p>This removes progress from this browser and unpairs it from your other devices. Their saved data stays unchanged. Export a backup first if you may want this data later.</p>
          <button type="button" class="btn-secondary btn-sm" data-export-before-loss>Export backup</button>
          <button type="button" id="confirm-reset-btn" class="btn-danger btn-sm">Reset without export</button>
          <button type="button" id="cancel-reset-btn" class="btn-secondary btn-sm">Cancel</button>
        </div>
      `
          : ""
      }
    </div>

    <div class="settings-section card settings-data-loss-card">
      <div class="settings-row settings-data-loss-card__row">
        <div>
          <div>Log Out</div>
          <div class="text-muted">Clears your session on this device</div>
        </div>
        ${isConfirmingLogout ? "" : `<button id="logout-btn" class="btn-secondary btn-sm">Log Out</button>`}
      </div>
      ${isConfirmingLogout ? `
        <div class="confirm-inline" role="alertdialog" aria-labelledby="logout-confirm-title">
          <strong id="logout-confirm-title">Export your data before logging out?</strong>
          <p>Logging out unpairs this browser. Other paired devices keep their saved progress.</p>
          <p>Your data is stored only in this browser. Logging out clears it from this device. Export first if you want to keep it or move it elsewhere.</p>
          <button type="button" class="btn-secondary btn-sm" data-export-before-loss>Export backup</button>
          <button type="button" class="btn-danger btn-sm" data-loss-confirm="logout">Log out without export</button>
          <button type="button" class="btn-secondary btn-sm" data-loss-cancel="logout">Cancel</button>
        </div>
      ` : ""}
    </div>
  `,
};

// -------------------------------------
// Shared: wire up Complete/Delete clicks on any challenge list container
// Using document-level delegation to avoid memory leaks from repeated attachments
// -------------------------------------
function attachChallengeListDelegation(listElId) {
  const listEl = document.getElementById(listElId);
  if (!listEl) return;

  // Use document-level delegation - only attach once
  // The listElId parameter is kept for backwards compatibility but not used
  // All challenge action buttons have data-action attributes
  if (!document.__challengeDelegationAttached) {
    document.__challengeDelegationAttached = true;
    document.addEventListener("click", (event) => {
      const summary = event.target.closest(".challenge-card__more > summary");
      if (summary) {
        const details = summary.parentElement;
        requestAnimationFrame(() => {
          if (!details.isConnected || !details.open) {
            details.classList.remove("opens-upward");
            return;
          }
          const menu = details.querySelector(".challenge-card__more-menu");
          const summaryRect = summary.getBoundingClientRect();
          const menuHeight = menu.getBoundingClientRect().height;
          const bottomNav = document.body.classList.contains("nav-layout-bottom")
            ? document.querySelector(".app-nav")?.getBoundingClientRect()
            : null;
          const header = document.querySelector(".app-header")?.getBoundingClientRect();
          const visibleBottom = bottomNav?.height > 0
            ? Math.min(window.innerHeight, bottomNav.top)
            : window.innerHeight;
          const visibleTop = header?.bottom > 0 && header.bottom < summaryRect.top
            ? header.bottom
            : 0;
          const spaceBelow = visibleBottom - summaryRect.bottom;
          const spaceAbove = summaryRect.top - visibleTop;
          details.classList.toggle("opens-upward", spaceBelow < menuHeight + 12 && spaceAbove > spaceBelow);
        });
        return;
      }

      if (event.target.closest(".challenge-card__more-menu")) return;
      document.querySelectorAll(".challenge-card__more[open]").forEach((details) => {
        details.open = false;
        details.classList.remove("opens-upward");
      });
    });

    document.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-action]");
      if (!btn) return;

      const card = e.target.closest(".challenge-card");
      const id = card?.dataset.id;
      if (!id) return;

      const action = btn.dataset.action;

      if (action === "edit") {
        editingChallengeId = id;
        confirmingChallengeDeleteSeriesId = null;
        renderView();
        document.querySelector("[data-challenge-edit-form] input[name='title']")?.focus();
        return;
      }

      if (action === "cancel-edit") {
        editingChallengeId = null;
        renderView();
        return;
      }

      if (action === "complete") {
        completeChallenge(id);
        renderView();
      }

      if (action === "delete") {
        deleteChallenge(id);
        renderView();
      }

      if (action === "delete-series") {
        confirmingChallengeDeleteSeriesId = id;
        renderView();
      }

      if (action === "delete-series-confirm") {
        deleteChallengeSeries(id);
        confirmingChallengeDeleteSeriesId = null;
        renderView();
      }

      if (action === "delete-series-cancel") {
        confirmingChallengeDeleteSeriesId = null;
        renderView();
      }

      if (action === "archive") {
        archiveChallenge(id);
        renderView();
      }

      if (action === "unarchive") {
        unarchiveChallenge(id);
        renderView();
      }
    });
    document.addEventListener("submit", (event) => {
      const form = event.target.closest("[data-challenge-edit-form]");
      if (!form) return;
      event.preventDefault();
      const formData = new FormData(form);
      const result = updateChallenge(form.dataset.challengeEditForm, {
        title: formData.get("title"),
        difficulty: formData.get("difficulty"),
        category: formData.get("category"),
        recurrence: formData.get("recurrence"),
        scheduledDate: formData.get("scheduledDate"),
      }, formData.get("scope") || "single");
      const error = form.querySelector(".challenge-edit-form__error");
      if (!result.ok) {
        if (error) error.textContent = result.error;
        return;
      }
      editingChallengeId = null;
      renderView();
      showToast(result.updatedCount > 1
        ? `Challenge updated for this and ${result.updatedCount - 1} future occurrences.`
        : "Challenge updated.");
    });
  }
}

function getDashboardFabBounds(fab) {
  const margin = 16;
  const width = fab.offsetWidth;
  const height = fab.offsetHeight;
  const viewport = window.visualViewport;
  const viewportLeft = viewport?.offsetLeft || 0;
  const viewportTop = viewport?.offsetTop || 0;
  const viewportRight = viewport ? viewportLeft + viewport.width : window.innerWidth;
  const viewportBottom = viewport ? viewportTop + viewport.height : window.innerHeight;
  const minLeft = viewportLeft + margin;
  const maxLeft = Math.max(minLeft, viewportRight - width - margin);
  const minTop = viewportTop + margin;
  let maxTop = Math.max(minTop, viewportBottom - height - margin);
  const nav = document.querySelector(".app-nav");
  if (document.body.classList.contains("nav-layout-bottom") && nav) {
    const navStyle = getComputedStyle(nav);
    const navRect = nav.getBoundingClientRect();
    if (navStyle.visibility !== "hidden" && navRect.height && navRect.top < viewportBottom) {
      maxTop = Math.max(minTop, Math.min(maxTop, navRect.top - height - margin));
    }
  }
  return { minLeft, maxLeft, minTop, maxTop };
}

function applyDashboardFabPosition(fab) {
  if (isMobileViewport()) {
    fab.removeAttribute("title");
  } else {
    fab.title = "Add challenge · drag to reposition";
  }
  const bounds = getDashboardFabBounds(fab);
  const position = dashboardFabPosition || { x: 1, y: 1 };
  const left = bounds.minLeft + position.x * (bounds.maxLeft - bounds.minLeft);
  const top = bounds.minTop + position.y * (bounds.maxTop - bounds.minTop);
  fab.style.left = `${left}px`;
  fab.style.top = `${top}px`;
  fab.style.right = "auto";
  fab.style.bottom = "auto";
}

function repositionDashboardFab() {
  const fab = document.getElementById("dashboard-challenge-fab");
  if (!fab) return;
  requestAnimationFrame(() => {
    if (fab.isConnected) applyDashboardFabPosition(fab);
  });
}

window.addEventListener("resize", repositionDashboardFab);
window.visualViewport?.addEventListener("resize", repositionDashboardFab);

function attachDashboardFabHandlers(fab, dialog) {
  const openQuickAdd = () => {
    if (typeof dialog?.showModal !== "function") {
      showToast("Your browser does not support the challenge dialog.");
      return;
    }
    dialog.showModal();
    fab.classList.add("is-opening");
    window.setTimeout(() => fab.classList.remove("is-opening"), 420);
    if (!window.matchMedia("(pointer: coarse)").matches) {
      document.getElementById("quick-add-input")?.focus();
    }
  };

  if (isMobileViewport()) {
    fab.removeAttribute("title");
  }

  applyDashboardFabPosition(fab);
  dashboardFabResizeObserver?.disconnect();
  if (typeof ResizeObserver === "function") {
    dashboardFabResizeObserver = new ResizeObserver(() => {
      if (fab.isConnected) requestAnimationFrame(() => applyDashboardFabPosition(fab));
    });
    dashboardFabResizeObserver.observe(fab);
    const nav = document.querySelector(".app-nav");
    if (nav) dashboardFabResizeObserver.observe(nav);
  }
  let pointer = null;
  let suppressClickUntil = 0;

  fab.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.isPrimary === false) return;
    const rect = fab.getBoundingClientRect();
    pointer = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
      moved: false,
    };
    fab.setPointerCapture(event.pointerId);
  });

  fab.addEventListener("pointermove", (event) => {
    if (!pointer || event.pointerId !== pointer.id) return;
    if (!pointer.moved && Math.hypot(event.clientX - pointer.startX, event.clientY - pointer.startY) < 6) return;
    if (!pointer.moved) {
      pointer.moved = true;
      fab.classList.add("is-dragging");
      fab.style.left = `${pointer.left}px`;
      fab.style.top = `${pointer.top}px`;
      fab.style.right = "auto";
      fab.style.bottom = "auto";
    }
    event.preventDefault();
    const bounds = getDashboardFabBounds(fab);
    const left = Math.max(bounds.minLeft, Math.min(bounds.maxLeft, pointer.left + event.clientX - pointer.startX));
    const top = Math.max(bounds.minTop, Math.min(bounds.maxTop, pointer.top + event.clientY - pointer.startY));
    fab.style.left = `${left}px`;
    fab.style.top = `${top}px`;
  });

  const finishPointer = (event) => {
    if (!pointer || event.pointerId !== pointer.id) return;
    const drag = pointer;
    pointer = null;
    if (!drag.moved) return;

    const bounds = getDashboardFabBounds(fab);
    const rect = fab.getBoundingClientRect();
    const viewport = window.visualViewport;
    const viewportCenter = viewport
      ? viewport.offsetLeft + viewport.width / 2
      : window.innerWidth / 2;
    const left = rect.left + rect.width / 2 < viewportCenter
      ? bounds.minLeft
      : bounds.maxLeft;
    const top = Math.max(bounds.minTop, Math.min(bounds.maxTop, rect.top));
    fab.classList.remove("is-dragging");
    fab.classList.add("is-snapping");
    requestAnimationFrame(() => {
      fab.style.left = `${left}px`;
      fab.style.top = `${top}px`;
      dashboardFabPosition = {
        x: bounds.maxLeft === bounds.minLeft ? 1 : (left - bounds.minLeft) / (bounds.maxLeft - bounds.minLeft),
        y: bounds.maxTop === bounds.minTop ? 1 : (top - bounds.minTop) / (bounds.maxTop - bounds.minTop),
      };
    });
    window.setTimeout(() => fab.classList.remove("is-snapping"), 280);
    suppressClickUntil = Date.now() + 400;
  };
  fab.addEventListener("pointerup", finishPointer);
  fab.addEventListener("pointercancel", finishPointer);

  fab.addEventListener("click", (event) => {
    if (Date.now() < suppressClickUntil) {
      event.preventDefault();
      return;
    }
    openQuickAdd();
  });
}

// -------------------------------------
// Wire up the dashboard view after it's rendered
// -------------------------------------
function attachDashboardHandlers() {
  attachChallengeListDelegation("dashboard-overdue-list");
  attachChallengeListDelegation("dashboard-due-today-list");

  document.querySelector("[data-open-daily-goal-settings]")?.addEventListener("click", () => {
    navigateTo("settings");
    const goalHeading = document.getElementById("daily-goal-settings-title");
    goalHeading?.scrollIntoView({ block: "center" });
    goalHeading?.focus({ preventScroll: true });
  });

  // First-time user: Add First Challenge button
  const firstChallengeBtn = document.getElementById("first-challenge-btn");
  if (firstChallengeBtn) {
    firstChallengeBtn.addEventListener("click", () => {
      const added = addChallenge("Read for 5 minutes", "easy", getTodayDateString(), "learning");
      if (!added) {
        showToast("Could not add your first challenge. Please try again.");
        return;
      }
      triggerActionFeedback();
      showToast("Your first step is ready. Go make it a win.");
      renderView();
    });
  }

  const customFirstChallengeBtn = document.getElementById("custom-first-challenge-btn");
  if (customFirstChallengeBtn) {
    customFirstChallengeBtn.addEventListener("click", () => {
      dismissFirstStepWelcome();
      navigateTo("challenges");
    });
  }

  document.querySelector("[data-dismiss-first-step]")?.addEventListener("click", () => {
    dismissFirstStepWelcome();
    renderView();
  });

  document.getElementById("dashboard-starter-routines")?.addEventListener("click", () => {
    navigateTo("habits");
  });

  const quickAddDialog = document.getElementById("dashboard-quick-add-dialog");
  const challengeFab = document.getElementById("dashboard-challenge-fab");
  if (challengeFab) attachDashboardFabHandlers(challengeFab, quickAddDialog);

  document.querySelector("[data-close-quick-add]")?.addEventListener("click", () => {
    quickAddDialog?.close();
  });
  quickAddDialog?.addEventListener("click", (event) => {
    if (event.target === quickAddDialog) quickAddDialog.close();
  });

  const quickAddForm = document.getElementById("quick-add-form");
  const quickAddInput = document.getElementById("quick-add-input");
  document.querySelectorAll("[data-quick-challenge-suggestion]").forEach((suggestion) => {
    suggestion.addEventListener("click", () => {
      if (!quickAddInput) return;
      quickAddInput.value = suggestion.dataset.quickChallengeSuggestion;
      quickAddInput.classList.remove("input-error");
      document.getElementById("quick-add-error").textContent = "";
      document.querySelectorAll("[data-quick-challenge-suggestion]").forEach((button) => {
        button.classList.toggle("is-selected", button === suggestion);
      });
      quickAddInput.focus();
    });
  });

  if (quickAddForm) {
    quickAddForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const input = document.getElementById("quick-add-input");
      const errorEl = document.getElementById("quick-add-error");

      const result = validateText(input.value, {
        ...VALIDATION_RULES.challengeTitle,
        fieldName: "Challenge title",
      });

      if (!result.isValid) {
        if (errorEl) errorEl.textContent = result.errorMessage;
        input.classList.add("input-error");
        input.focus();
        return;
      }

      if (errorEl) errorEl.textContent = "";
      input.classList.remove("input-error");
      const recurrence = document.getElementById("quick-add-recurrence")?.value || "none";
      if (!addChallenge(result.value, "easy", getTodayDateString(), "general", recurrence)) {
        showToast("Could not add that challenge. Check the name and try again.", "error");
        return;
      }
      quickAddDialog?.close();
      renderView();
      showToast("Quick quest added. One small win at a time.");
    });

    quickAddInput?.addEventListener("input", (event) => {
      event.currentTarget.classList.remove("input-error");
      const errorEl = document.getElementById("quick-add-error");
      if (errorEl) errorEl.textContent = "";
      document.querySelectorAll("[data-quick-challenge-suggestion]").forEach((button) => {
        button.classList.remove("is-selected");
      });
    });
  }

  const resumeLockInBtn = document.getElementById("dashboard-resume-lockin-btn");
  if (resumeLockInBtn) {
    resumeLockInBtn.addEventListener("click", () => {
      navigateTo("lockin");
    });
  }

}

function attachHabitHandlers() {
  if (!document.__habitDelegationAttached) {
    document.__habitDelegationAttached = true;
    document.addEventListener("click", (event) => {
      const toggle = event.target.closest("[data-habit-toggle]");
      if (toggle && !toggle.disabled) {
        const didToggle = toggleHabitCompletion(toggle.dataset.habitId, toggle.dataset.habitDate);
        if (didToggle) renderView();
        return;
      }

      const archiveButton = event.target.closest("[data-habit-archive]");
      if (archiveButton) {
        archiveHabit(archiveButton.dataset.habitArchive);
        renderView();
        return;
      }

      const editButton = event.target.closest("[data-habit-edit]");
      if (editButton) {
        editingHabitId = editingHabitId === editButton.dataset.habitEdit ? null : editButton.dataset.habitEdit;
        renderView();
        return;
      }

      const deleteButton = event.target.closest("[data-habit-delete]");
      if (deleteButton) {
        confirmingHabitDeleteId = deleteButton.dataset.habitDelete;
        renderView();
        document.querySelector(".habit-delete-overlay [data-habit-delete-cancel]")?.focus();
        return;
      }

      if (event.target.closest("[data-habit-delete-cancel]")) {
        confirmingHabitDeleteId = null;
        renderView();
        return;
      }

      if (event.target.matches(".habit-delete-overlay")) {
        confirmingHabitDeleteId = null;
        renderView();
        return;
      }

      if (event.target.closest("[data-habit-delete-confirm]")) {
        const deleted = deleteHabit(confirmingHabitDeleteId);
        confirmingHabitDeleteId = null;
        editingHabitId = null;
        renderView();
        if (deleted) showToast("Habit deleted. Previously earned XP remains yours.");
        return;
      }

      const periodButton = event.target.closest("[data-habit-period]");
      if (periodButton) {
        habitAnalyticsPeriod = periodButton.dataset.habitPeriod;
        renderView();
        return;
      }

      const periodOffsetButton = event.target.closest("[data-habit-period-offset]");
      if (periodOffsetButton) {
        habitAnalyticsDate = shiftDateByPeriod(
          habitAnalyticsDate,
          habitAnalyticsPeriod,
          Number(periodOffsetButton.dataset.habitPeriodOffset)
        );
        habitWeekViewDate = new Date(habitAnalyticsDate);
        renderView();
        return;
      }

      if (event.target.closest("[data-habit-period-today]")) {
        habitAnalyticsDate = new Date(`${getTodayDateString()}T00:00:00`);
        habitWeekViewDate = new Date(habitAnalyticsDate);
        renderView();
        return;
      }

      const monthButton = event.target.closest("[data-habit-month]");
      if (monthButton) {
        habitAnalyticsDate = new Date(`${monthButton.dataset.habitMonth}-01T00:00:00`);
        habitWeekViewDate = new Date(habitAnalyticsDate);
        habitAnalyticsPeriod = "month";
        renderView();
        return;
      }

      const weekButton = event.target.closest("[data-habit-week-start]");
      if (weekButton) {
        habitAnalyticsDate = new Date(`${weekButton.dataset.habitWeekStart}T00:00:00`);
        habitWeekViewDate = new Date(habitAnalyticsDate);
        habitAnalyticsPeriod = "week";
        renderView();
        return;
      }

      const dateButton = event.target.closest("[data-habit-date]");
      if (dateButton) {
        habitAnalyticsDate = new Date(`${dateButton.dataset.habitDate}T00:00:00`);
        habitWeekViewDate = new Date(habitAnalyticsDate);
        habitAnalyticsPeriod = "day";
        renderView();
        return;
      }

      const moveButton = event.target.closest("[data-habit-move]");
      if (moveButton) {
        const active = getActiveHabits();
        const index = active.findIndex((habit) => habit.id === moveButton.dataset.habitId);
        const destination = active[index + (moveButton.dataset.habitMove === "up" ? -1 : 1)];
        if (destination && reorderHabits(moveButton.dataset.habitId, destination.id)) renderView();
        return;
      }

      const navigateButton = event.target.closest("[data-navigate]");
      if (navigateButton) {
        navigateTo(navigateButton.dataset.navigate);
      }
    });
    let habitPointerDrag = null;
    const clearHabitPointerDrag = () => {
      document.body.classList.remove("is-reordering-habits");
      document.querySelectorAll(".habit-manager-table__row.is-dragging, .habit-manager-table__row.is-drop-before, .habit-manager-table__row.is-drop-after")
        .forEach((row) => row.classList.remove("is-dragging", "is-drop-before", "is-drop-after"));
      habitPointerDrag = null;
    };
    document.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const handle = event.target instanceof Element
        ? event.target.closest("[data-habit-drag-handle]")
        : null;
      if (!handle) return;
      habitPointerDrag = {
        pointerId: event.pointerId,
        sourceId: handle.dataset.habitDragHandle,
        sourceRow: handle.closest(".habit-manager-table__row"),
        startX: event.clientX,
        startY: event.clientY,
        targetId: null,
        position: "before",
        active: false,
      };
      handle.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    document.addEventListener("pointermove", (event) => {
      const drag = habitPointerDrag;
      if (!drag || event.pointerId !== drag.pointerId) return;
      if (!drag.active && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 7) return;
      event.preventDefault();
      if (!drag.active) {
        drag.active = true;
        drag.sourceRow?.classList.add("is-dragging");
        document.body.classList.add("is-reordering-habits");
      }

      const target = document.elementFromPoint(event.clientX, event.clientY)
        ?.closest(".habit-manager-table__row:not(.is-archived)");
      document.querySelectorAll(".habit-manager-table__row.is-drop-before, .habit-manager-table__row.is-drop-after")
        .forEach((row) => row.classList.remove("is-drop-before", "is-drop-after"));
      if (!target || target === drag.sourceRow) {
        drag.targetId = null;
        return;
      }
      drag.position = event.clientY < target.getBoundingClientRect().top + target.getBoundingClientRect().height / 2
        ? "before"
        : "after";
      drag.targetId = target.dataset.habitCard;
      target.dataset.dropPosition = drag.position;
      target.classList.add(drag.position === "before" ? "is-drop-before" : "is-drop-after");
    });
    document.addEventListener("pointerup", (event) => {
      const drag = habitPointerDrag;
      if (!drag || event.pointerId !== drag.pointerId) return;
      const shouldReorder = drag.active && drag.targetId &&
        reorderHabits(drag.sourceId, drag.targetId, drag.position);
      clearHabitPointerDrag();
      if (shouldReorder) renderView();
    });
    document.addEventListener("pointercancel", (event) => {
      if (habitPointerDrag?.pointerId === event.pointerId) clearHabitPointerDrag();
    });
    document.addEventListener("lostpointercapture", (event) => {
      if (habitPointerDrag?.pointerId === event.pointerId && habitPointerDrag.active) {
        clearHabitPointerDrag();
      }
    });
  }

  const templateDialog = document.getElementById("habit-template-dialog");
  document.getElementById("habit-template-open-btn")?.addEventListener("click", () => {
    if (!templateDialog || templateDialog.open) return;
    const isMobile = window.matchMedia("(max-width: 760px)").matches;
    templateDialog.classList.toggle("is-mobile-selecting", isMobile);
    templateDialog.classList.remove("is-mobile-preview");
    templateDialog.showModal();
  });
  templateDialog?.addEventListener("click", (event) => {
    if (event.target === templateDialog || event.target.closest("[data-close-habit-templates]")) {
      templateDialog.close();
      return;
    }

    if (event.target.closest("[data-template-back]")) {
      templateDialog.classList.remove("is-mobile-preview");
      templateDialog.querySelector(".habit-template-dialog__body").scrollTop = 0;
      return;
    }

    if (event.target.closest("[data-template-cancel]")) {
      const conflictSlot = event.target.closest("[data-template-card]")
        ?.querySelector("[data-template-conflict-slot]");
      if (conflictSlot) {
        conflictSlot.replaceChildren();
        conflictSlot.hidden = true;
        return;
      }
      const selectedId = templateDialog.querySelector("[data-template-choice].is-selected")?.dataset.templateChoice;
      const selectedTemplate = HABIT_TEMPLATES.find((item) => item.id === selectedId);
      if (selectedTemplate) {
        document.getElementById("habit-template-preview").innerHTML =
          renderHabitTemplatePreview(selectedTemplate);
      }
      return;
    }

    const choice = event.target.closest("[data-template-choice]");
    if (choice) {
      const selectedTemplate = HABIT_TEMPLATES.find((template) => template.id === choice.dataset.templateChoice);
      if (!selectedTemplate) return;
      templateDialog.querySelectorAll("[data-template-choice]").forEach((button) => {
        const isSelected = button === choice;
        button.classList.toggle("is-selected", isSelected);
        button.setAttribute("aria-pressed", String(isSelected));
      });
      document.getElementById("habit-template-preview").innerHTML = renderHabitTemplatePreview(selectedTemplate);
      if (templateDialog.classList.contains("is-mobile-selecting")) {
        templateDialog.classList.add("is-mobile-preview");
        templateDialog.querySelector(".habit-template-dialog__body").scrollTop = 0;
        templateDialog.querySelector("[data-template-back]")?.focus();
      }
      return;
    }

    const addButton = event.target.closest("[data-add-habit-template]");
    const mergeButton = event.target.closest("[data-template-merge]");
    const replaceButton = event.target.closest("[data-template-replace]");
    if (!addButton && !mergeButton && !replaceButton) return;

    const conflictPanel = event.target.closest("[data-template-conflict]");
    const selectedId = addButton?.dataset.addHabitTemplate ||
      conflictPanel?.dataset.templateConflict ||
      templateDialog.querySelector("[data-template-choice].is-selected")?.dataset.templateChoice;
    const template = HABIT_TEMPLATES.find((item) => item.id === selectedId);
    const preview = document.getElementById("habit-template-preview");
    const error = conflictPanel?.querySelector("[data-template-error]") ||
      addButton?.closest("[data-template-card]")?.querySelector("[data-template-error]") ||
      templateDialog.querySelector("[data-template-error]");
    if (!template || !preview) return;

    if (addButton) {
      const currentTemplates = HABIT_TEMPLATES.filter((item) =>
        item.id !== template.id && getActiveHabitTemplateIds().includes(item.id)
      );
      if (currentTemplates.length) {
        const mobileSlot = addButton.closest("[data-template-card]")
          ?.querySelector("[data-template-conflict-slot]");
        if (mobileSlot) {
          mobileSlot.innerHTML = renderHabitTemplateConflict(template, currentTemplates);
          mobileSlot.hidden = false;
          mobileSlot.scrollIntoView({ block: "nearest", behavior: "smooth" });
          mobileSlot.querySelector("[data-template-merge]")?.focus();
        } else {
          preview.innerHTML = renderHabitTemplateConflict(template, currentTemplates);
          templateDialog.classList.add("is-mobile-preview");
          templateDialog.querySelector("[data-template-merge]")?.focus();
        }
        return;
      }
    }

    const result = applyHabitTemplate(template, replaceButton ? "replace" : "merge");
    if (!result.readyCount || (result.failures.length && result.readyCount < template.habits.length)) {
      if (error) {
        error.textContent = result.failures[0] || "Questify couldn't add this routine. Please try again.";
      }
      return;
    }

    templateDialog.close();
    renderView();
    showToast(result.replaced
      ? `${template.label} is on. Your previous routine is archived with its progress safe.`
      : `${template.label} is on — ${result.readyCount} habits ready.`,
    result.failures.length ? "error" : "success");
  });

  const form = document.getElementById("add-habit-form");
  if (form) {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const input = document.getElementById("add-habit-input");
      const descriptionInput = document.getElementById("add-habit-description");
      const error = document.getElementById("add-habit-error");
      const formData = new FormData(form);
      const result = addHabit(
        input.value,
        descriptionInput.value,
        String(formData.get("difficulty") || "medium"),
        String(formData.get("category") || "general")
      );
      if (!result.ok) {
        error.textContent = result.error;
        input.classList.add("input-error");
        return;
      }
      renderView();
      document.getElementById("add-habit-input")?.focus();
    });
  }

  document.querySelectorAll("[data-habit-edit-form]").forEach((editForm) => {
    editForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const formData = new FormData(editForm);
      const result = editHabit(
        editForm.dataset.habitEditForm,
        String(formData.get("title") || ""),
        String(formData.get("description") || ""),
        String(formData.get("difficulty") || "medium"),
        String(formData.get("category") || "general")
      );
      if (!result.ok) {
        editForm.querySelector("[data-habit-edit-error]").textContent = result.error;
        return;
      }
      editingHabitId = null;
      renderView();
      showToast("Habit updated. Its check-in history is unchanged.");
    });
  });

  const previousWeek = document.getElementById("habits-week-prev-btn");
  if (previousWeek) {
    previousWeek.addEventListener("click", () => {
      habitWeekViewDate.setDate(habitWeekViewDate.getDate() - 7);
      habitAnalyticsDate = new Date(habitWeekViewDate);
      habitAnalyticsPeriod = "week";
      renderView();
    });
  }

  const nextWeek = document.getElementById("habits-week-next-btn");
  if (nextWeek) {
    nextWeek.addEventListener("click", () => {
      habitWeekViewDate.setDate(habitWeekViewDate.getDate() + 7);
      habitAnalyticsDate = new Date(habitWeekViewDate);
      habitAnalyticsPeriod = "week";
      renderView();
    });
  }
}

// -------------------------------------
// Wire up the calendar view after it's rendered
// -------------------------------------
function attachCalendarHandlers() {
  document.querySelectorAll("[data-calendar-mode]").forEach((button) => {
    button.addEventListener("click", () => {
      calendarViewMode = button.dataset.calendarMode;
      calendarViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
      weekViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
      renderView();
    });
  });

  const todayButton = document.getElementById("calendar-today-btn");
  if (todayButton) {
    todayButton.addEventListener("click", () => {
      calendarSelectedDate = getTodayDateString();
      calendarViewDate = new Date();
      weekViewDate = new Date();
      renderView();
    });
  }

  document.querySelectorAll("[data-calendar-day-offset]").forEach((button) => {
    button.addEventListener("click", () => {
      calendarSelectedDate = addDaysToDateString(calendarSelectedDate, Number(button.dataset.calendarDayOffset));
      calendarViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
      weekViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
      renderView();
    });
  });

  const prevBtn = document.getElementById("calendar-prev-btn");
  if (prevBtn) {
    prevBtn.addEventListener("click", () => {
      const selected = new Date(`${calendarSelectedDate}T00:00:00`);
      const target = new Date(calendarViewDate.getFullYear(), calendarViewDate.getMonth() - 1, 1);
      const day = Math.min(selected.getDate(), new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate());
      calendarViewDate = target;
      calendarSelectedDate = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      weekViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
      renderView();
    });
  }

  const nextBtn = document.getElementById("calendar-next-btn");
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      const selected = new Date(`${calendarSelectedDate}T00:00:00`);
      const target = new Date(calendarViewDate.getFullYear(), calendarViewDate.getMonth() + 1, 1);
      const day = Math.min(selected.getDate(), new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate());
      calendarViewDate = target;
      calendarSelectedDate = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      weekViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
      renderView();
    });
  }

  document.querySelectorAll("[data-calendar-year-offset]").forEach((button) => {
    button.addEventListener("click", () => {
      const offset = Number(button.dataset.calendarYearOffset);
      const selected = new Date(`${calendarSelectedDate}T00:00:00`);
      const targetYear = calendarViewDate.getFullYear() + offset;
      const target = new Date(targetYear, calendarViewDate.getMonth(), 1);
      const day = Math.min(selected.getDate(), new Date(targetYear, target.getMonth() + 1, 0).getDate());
      calendarViewDate = target;
      calendarSelectedDate = `${targetYear}-${String(target.getMonth() + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      weekViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
      renderView();
    });
  });

  document.querySelectorAll("[data-calendar-month]").forEach((button) => {
    button.addEventListener("click", () => {
      const monthDate = `${button.dataset.calendarMonth}-01`;
      calendarSelectedDate = monthDate;
      calendarViewDate = new Date(`${monthDate}T00:00:00`);
      weekViewDate = new Date(`${monthDate}T00:00:00`);
      calendarViewMode = "month";
      renderView();
    });
  });

  document.querySelectorAll("[data-calendar-best-day]").forEach((button) => {
    button.addEventListener("click", () => openCalendarDay(button.dataset.calendarBestDay));
  });

  document.querySelectorAll(".calendar-day[data-calendar-date]").forEach((dayButton) => {
    dayButton.addEventListener("click", () => {
      calendarSelectedDate = dayButton.dataset.calendarDate;
      calendarViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
      weekViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
      calendarViewMode = "week";
      renderView();
    });
  });

  const weekPrevBtn = document.getElementById("week-prev-btn");
  if (weekPrevBtn) {
    weekPrevBtn.addEventListener("click", () => {
      weekViewDate.setDate(weekViewDate.getDate() - 7);
      calendarSelectedDate = addDaysToDateString(calendarSelectedDate, -7);
      calendarViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
      renderView();
    });
  }

  const weekNextBtn = document.getElementById("week-next-btn");
  if (weekNextBtn) {
    weekNextBtn.addEventListener("click", () => {
      weekViewDate.setDate(weekViewDate.getDate() + 7);
      calendarSelectedDate = addDaysToDateString(calendarSelectedDate, 7);
      calendarViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
      renderView();
    });
  }

  const weekGrid = document.getElementById("week-grid");
  if (weekGrid) {
    weekGrid.addEventListener("click", (event) => {
      const chip = event.target.closest(".week-chip.is-active");
      if (chip) {
        const id = chip.dataset.id;
        if (!id) return;
        completeChallenge(id);
        renderView();
        return;
      }

      const dayCard = event.target.closest(".week-day-card");
      if (dayCard) {
        calendarSelectedDate = dayCard.dataset.date;
        calendarViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
        calendarViewMode = "day";
        renderView();
      }
    });

    weekGrid.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const dayCard = event.target.closest(".week-day-card");
      if (!dayCard) return;
      event.preventDefault();
      calendarSelectedDate = dayCard.dataset.date;
      calendarViewDate = new Date(`${calendarSelectedDate}T00:00:00`);
      calendarViewMode = "day";
      renderView();
    });
  }

  const dayDetailOverlay = document.getElementById("day-detail-overlay");
  if (dayDetailOverlay) {
    dayDetailOverlay.addEventListener("click", (event) => {
      if (event.target.id === "day-detail-overlay") {
        dayDetailDate = null;
        renderView();
      }
    });
  }

  const dayDetailCloseBtn = document.getElementById("day-detail-close-btn");
  if (dayDetailCloseBtn) {
    dayDetailCloseBtn.addEventListener("click", () => {
      dayDetailDate = null;
      renderView();
    });
  }
}

// -------------------------------------
// Wire up the challenges view after it's rendered
// -------------------------------------
function attachChallengesHandlers() {
  document.querySelectorAll(".lockin-open-window-btn").forEach((button) => {
    button.addEventListener("click", openLockInFocusWindow);
  });

  document.getElementById("lockin-timer-app-toggle")?.addEventListener("click", () => {
    const timerWidget = getFloatingWidget("timer");
    if (timerWidget?.mode === "app" && timerWidget.ownerId === appWindowId) {
      setFloatingWidget("timer", null);
    } else {
      if (lockInPictureInPictureWindow && !lockInPictureInPictureWindow.closed) {
        closeLockInPictureInPicture();
      }
      setFloatingWidget("timer", { mode: "app", kind: "lockin", id: getActiveLockIn()?.id });
    }
    renderView();
  });

  document.getElementById("lockin-session-note-app-btn")?.addEventListener("click", () => {
    const noteWidget = getFloatingWidget("note");
    if (noteWidget?.mode === "app" && noteWidget.kind === "session" && noteWidget.ownerId === appWindowId) {
      setFloatingWidget("note", null);
    } else {
      const active = getActiveLockIn();
      if (active) setFloatingWidget("note", { mode: "app", kind: "session", id: active.id });
    }
    renderView();
  });

  const lockInNoteInput = document.getElementById("lockin-note-input");
  if (lockInNoteInput) {
    lockInNoteInput.addEventListener("input", () => {
      const active = getActiveLockIn();
      if (!active) return;
      active.sessionNote = lockInNoteInput.value.slice(0, 500);
      const savedLabel = document.getElementById("lockin-note-saved");
      if (savedLabel) savedLabel.textContent = active.savedNoteId
        ? "Session changes not saved to Sticky Notes"
        : "Session only";
      saveState();
      syncSessionNotePictureInPicture();
    });
  }
  document.getElementById("lockin-session-note-pip-btn")?.addEventListener("click", toggleSessionNotePictureInPicture);
  document.getElementById("lockin-save-note-btn")?.addEventListener("click", saveLockInNoteToLibrary);
  document.querySelectorAll("[data-lockin-note-color]").forEach((button) => {
    button.addEventListener("click", () => updateLockInNoteColor(button.dataset.lockinNoteColor));
  });
  document.getElementById("lockin-note-color")?.addEventListener("input", (event) => {
    updateLockInNoteColor(event.currentTarget.value);
  });

  document.getElementById("lockin-focus-window-close")?.addEventListener("click", () => {
    if (window.opener && !window.opener.closed) {
      window.close();
      return;
    }
    const appUrl = new URL(window.location.href);
    appUrl.searchParams.delete("focus");
    appUrl.hash = "";
    window.location.replace(appUrl.toString());
  });
  document.getElementById("lockin-picture-in-picture-btn")?.addEventListener("click", openLockInPictureInPicture);
  document.querySelectorAll("[data-timer-pin]").forEach((button) => {
    button.addEventListener("click", openLockInPictureInPicture);
  });
  document.querySelectorAll("[data-timer-break-start]").forEach((button) => {
    button.addEventListener("click", () => {
      if (startLockInBreak(button.dataset.timerBreakStart)) renderView();
    });
  });
  document.querySelectorAll("[data-timer-break-end]").forEach((button) => {
    button.addEventListener("click", () => finishLockInBreak(button.dataset.timerBreakEnd));
  });
  document.querySelectorAll("[data-timer-complete-close]").forEach((button) => {
    button.addEventListener("click", () => {
      const id = button.dataset.timerCompleteClose;
      finishLockIn(id);
      removePictureInPictureItem("timer", id);
      if (isLockInTimerWindow) window.close();
      else renderView();
    });
  });
  document.querySelectorAll("[data-timer-new]").forEach((button) => {
    button.addEventListener("click", () => {
      const id = button.dataset.timerNew;
      finishLockIn(id);
      startNewLockInFromPictureInPicture(id);
    });
  });
  document.querySelectorAll("[data-timer-window-close], [data-session-note-window-close]").forEach((button) => {
    button.addEventListener("click", () => window.close());
  });

  const quietFocusSwitch = document.getElementById("lockin-notifications-switch");
  if (quietFocusSwitch) {
    const toggleQuietFocus = () => {
      setBlockNotificationsDuringLockIn(!state.preferences.blockNotificationsDuringLockIn);
      renderView();
    };
    quietFocusSwitch.addEventListener("click", toggleQuietFocus);
    quietFocusSwitch.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggleQuietFocus();
      }
    });
  }

  const lockinStartForm = document.getElementById("lockin-start-form");
  if (lockinStartForm) {
    const lockinDurationSelect = document.getElementById("lockin-duration-select");
    const lockinCustomInput = document.getElementById("lockin-custom-minutes-input");
    const lockinDurationOptions = document.querySelector(".lockin-duration-options");
    const breakRows = document.getElementById("lockin-break-schedule-rows");
    const breakAddButton = document.getElementById("lockin-break-add");
    const breakSummary = document.getElementById("lockin-break-summary");
    const breakError = document.getElementById("lockin-break-error");
    const errorEl = document.getElementById("lockin-error");
    let breakSchedule = getDefaultLockInBreakSchedule(
      Math.min(240, Math.max(1, parseInt(state.preferences.lastLockInDuration, 10) || 60))
    );
    let breakScheduleCustomized = false;

    const getSelectedDuration = () => lockinDurationSelect.value === "custom"
      ? Number(lockinCustomInput.value)
      : Number(lockinDurationSelect.value);
    const readBreakSchedule = () => Array.from(
      breakRows.querySelectorAll(".lockin-break-row"),
      (row) => ({
        atMinutes: Number(row.querySelector("[data-break-at]").value),
        durationMinutes: Number(row.querySelector("[data-break-duration]").value),
      })
    );
    const getBreakValidationError = () => {
      const targetMinutes = getSelectedDuration();
      const seenTimes = new Set();
      for (const [index, row] of Array.from(breakRows.querySelectorAll(".lockin-break-row")).entries()) {
        const atInput = row.querySelector("[data-break-at]");
        const durationInput = row.querySelector("[data-break-duration]");
        const atMinutes = Number(atInput.value);
        const durationMinutes = Number(durationInput.value);
        const invalidTime = !Number.isInteger(atMinutes) || atMinutes < 1 || atMinutes >= targetMinutes || seenTimes.has(atMinutes);
        const invalidDuration = !Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 60;
        atInput.setAttribute("aria-invalid", String(invalidTime));
        durationInput.setAttribute("aria-invalid", String(invalidDuration));
        if (invalidTime) return `Break ${index + 1}: choose a whole-minute start time before your session ends.`;
        if (invalidDuration) return `Break ${index + 1}: choose a rest length between 1 and 60 whole minutes.`;
        seenTimes.add(atMinutes);
      }
      if (breakRows.querySelectorAll(".lockin-break-row").length > getMaximumLockInBreaks(targetMinutes)) {
        return targetMinutes >= 60
          ? "Sessions of 60 minutes or more allow up to three breaks."
          : "Sessions under 60 minutes allow one break.";
      }
      return "";
    };
    const renderBreakRows = () => {
      const targetMinutes = getSelectedDuration();
      breakRows.innerHTML = renderLockInBreakScheduleRows(breakSchedule, targetMinutes);
      breakSummary.textContent = getLockInBreakScheduleSummary(breakSchedule);
      breakAddButton.disabled = targetMinutes < 2;
      breakAddButton.querySelector("span").nextSibling.textContent =
        breakSchedule.length ? " Add another break" : " Add a break";
      if (breakError) breakError.textContent = "";
    };
    const updateBreakSummaryFromInputs = () => {
      const currentSchedule = readBreakSchedule();
      const normalized = normalizeLockInBreakSchedule(currentSchedule, getSelectedDuration());
      const validationError = getBreakValidationError();
      if (normalized) breakSchedule = normalized;
      breakSummary.textContent = normalized
        ? getLockInBreakScheduleSummary(normalized)
        : "Review break details";
      if (breakError) breakError.textContent = validationError;
      return Boolean(normalized);
    };
    const updateBreakScheduleForDuration = () => {
      const targetMinutes = getSelectedDuration();
      if (!Number.isInteger(targetMinutes) || targetMinutes < 1 || targetMinutes > 240) return;
      if (!breakScheduleCustomized) {
        breakSchedule = getDefaultLockInBreakSchedule(targetMinutes);
      } else if (targetMinutes < 2) {
        breakSchedule = [];
      } else {
        const previousBreakCount = breakSchedule.length;
        breakSchedule = breakSchedule
          .slice(0, getMaximumLockInBreaks(targetMinutes))
          .map((item) => ({
            ...item,
            atMinutes: Math.min(item.atMinutes, targetMinutes - 1),
          }));
        if (breakSchedule.length < previousBreakCount) {
          showToast(
            targetMinutes >= 60
              ? "This session allows up to three breaks. Extra breaks were removed."
              : "Sessions under 60 minutes allow one break. Extra breaks were removed.",
            "info"
          );
        }
      }
      renderBreakRows();
    };

    breakRows?.addEventListener("input", () => {
      breakScheduleCustomized = true;
      updateBreakSummaryFromInputs();
    });
    breakRows?.addEventListener("click", (event) => {
      const removeButton = event.target.closest("[data-remove-lockin-break]");
      if (!removeButton) return;
      const index = Number(removeButton.dataset.removeLockinBreak);
      const currentSchedule = readBreakSchedule();
      const normalized = normalizeLockInBreakSchedule(currentSchedule, getSelectedDuration());
      breakSchedule = normalized
        ? currentSchedule.filter((_, itemIndex) => itemIndex !== index)
        : breakSchedule.filter((_, itemIndex) => itemIndex !== index);
      breakScheduleCustomized = true;
      renderBreakRows();
    });
    breakAddButton?.addEventListener("click", () => {
      const targetMinutes = getSelectedDuration();
      const currentSchedule = normalizeLockInBreakSchedule(readBreakSchedule(), targetMinutes);
      if (!currentSchedule) {
        const message = getBreakValidationError() || "Complete each break time and length before adding another.";
        if (breakError) breakError.textContent = message;
        showToast(message, "error");
        return;
      }
      if (currentSchedule.length >= getMaximumLockInBreaks(targetMinutes)) {
        const message = targetMinutes >= 60
          ? "This session already has three breaks. Adjust or remove one to make room."
          : "Sessions under 60 minutes allow one break. Choose 60 minutes or more to add up to three.";
        if (breakError) breakError.textContent = message;
        showToast(message, "info");
        return;
      }
      let nextAtMinute = null;
      if (!currentSchedule.length) {
        nextAtMinute = getDefaultLockInBreakSchedule(targetMinutes)[0]?.atMinutes ?? null;
      } else {
        nextAtMinute = [0.25, 0.5, 0.75]
          .map((fraction) => Math.floor(targetMinutes * fraction))
          .find((minute) =>
            minute >= 1 &&
            minute < targetMinutes &&
            !currentSchedule.some((item) => item.atMinutes === minute)
          );
      }
      if (!nextAtMinute) return;
      breakSchedule = [...currentSchedule, { atMinutes: nextAtMinute, durationMinutes: 5 }]
        .sort((a, b) => a.atMinutes - b.atMinutes);
      breakScheduleCustomized = true;
      renderBreakRows();
    });

    lockinStartForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const titleInput = document.getElementById("lockin-title-input");
      const difficultySelect = document.getElementById("lockin-difficulty-select");
      const quietFocusInput = document.getElementById("lockin-start-quiet-input");

      const isCustom = lockinDurationSelect.value === "custom";
      const minutesValue = isCustom ? lockinCustomInput.value : lockinDurationSelect.value;

      if (isCustom && (!Number.isInteger(Number(lockinCustomInput.value)) || Number(lockinCustomInput.value) < 1 || Number(lockinCustomInput.value) > 240)) {
        errorEl.textContent = "Enter a whole number between 1 and 240 minutes.";
        return;
      }

      const normalizedBreakSchedule = normalizeLockInBreakSchedule(
        readBreakSchedule(),
        Number(minutesValue)
      );
      if (!normalizedBreakSchedule) {
        const message = getBreakValidationError() ||
          `This session allows up to ${getMaximumLockInBreaks(Number(minutesValue))} break${getMaximumLockInBreaks(Number(minutesValue)) === 1 ? "" : "s"}.`;
        if (breakError) breakError.textContent = message;
        showToast(message, "error");
        breakRows.querySelector('[aria-invalid="true"]')?.focus();
        return;
      }

      const result = startLockIn(
        titleInput.value,
        minutesValue,
        difficultySelect.value,
        quietFocusInput.checked,
        normalizedBreakSchedule
      );
      if (!result.ok) {
        errorEl.textContent = result.error;
        return;
      }
      errorEl.textContent = "";
      renderView();
    });
    if (lockinDurationSelect && lockinCustomInput && lockinDurationOptions) {
      lockinDurationOptions.addEventListener("click", (event) => {
        const option = event.target.closest(".lockin-duration-option");
        if (!option) return;

        lockinDurationSelect.value = option.dataset.duration;
        if (option.dataset.duration !== "custom") {
          state.preferences.lastLockInDuration = Number(option.dataset.duration);
          saveState();
          updateBreakScheduleForDuration();
        }
        lockinDurationOptions.querySelectorAll(".lockin-duration-option").forEach((button) => {
          const isSelected = button === option;
          button.classList.toggle("is-selected", isSelected);
          button.setAttribute("aria-pressed", String(isSelected));
        });

        const isCustom = lockinDurationSelect.value === "custom";
        lockinCustomInput.classList.toggle("is-hidden", !isCustom);
        if (isCustom) lockinCustomInput.focus();
      });
      lockinCustomInput.addEventListener("input", () => {
        const minutes = Number(lockinCustomInput.value);
        if (Number.isInteger(minutes) && minutes >= 1 && minutes <= 240) {
          state.preferences.lastLockInDuration = minutes;
          saveState();
          updateBreakScheduleForDuration();
        }
      });
    }
  }

  const lockinFinishBtn = document.getElementById("lockin-finish-btn");
  if (lockinFinishBtn) {
    lockinFinishBtn.addEventListener("click", () => {
      finishLockIn(lockinFinishBtn.dataset.id);
      renderView();
    });
  }

  const lockinCancelBtn = document.getElementById("lockin-cancel-btn");
  if (lockinCancelBtn) {
    lockinCancelBtn.addEventListener("click", () => {
      cancelLockIn(lockinCancelBtn.dataset.id);
      renderView();
    });
  }

  const lockinPauseBtn = document.getElementById("lockin-pause-btn");
  if (lockinPauseBtn) {
    lockinPauseBtn.addEventListener("click", () => {
      const active = getActiveLockIn();
      if (!active) return;
      if (active.isPaused) {
        resumeLockIn(lockinPauseBtn.dataset.id);
        showToast("Resumed");
      } else {
        pauseLockIn(lockinPauseBtn.dataset.id);
        showToast("Session paused");
      }
      triggerActionFeedback();
      renderView();
    });
  }

  const lockinAddTimeBtn = document.getElementById("lockin-add-time-btn");
  if (lockinAddTimeBtn) {
    lockinAddTimeBtn.addEventListener("click", () => {
      addLockInTime(lockinAddTimeBtn.dataset.id, 10);
      showToast("+10 minutes added");
      triggerActionFeedback();
      renderView();
      const timerEl = document.getElementById("lockin-timer");
      if (timerEl) {
        timerEl.classList.add("is-pulsing");
        setTimeout(() => timerEl.classList.remove("is-pulsing"), 500);
      }
    });
  }

  document.getElementById("lockin-break-btn")?.addEventListener("click", (event) => {
    const active = getActiveLockIn();
    if (!active || active.id !== event.currentTarget.dataset.id) return;
    if (active.isOnBreak) finishLockInBreak(active.id);
    else if (startLockInBreak(active.id)) renderView();
  });

  startLockInTicker();

  const form = document.getElementById("add-challenge-form");
  if (form) {
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const input = document.getElementById("add-challenge-input");
      const errorEl = document.getElementById("add-challenge-error");

      const result = validateText(input.value, {
        ...VALIDATION_RULES.challengeTitle,
        fieldName: "Challenge title",
      });

      if (!result.isValid) {
        errorEl.textContent = result.errorMessage;
        input.classList.add("input-error");
        return;
      }

      errorEl.textContent = "";
      input.classList.remove("input-error");
      const difficultySelect = document.getElementById("add-challenge-difficulty");
      const difficulty = difficultySelect ? difficultySelect.value : "easy";
      const categorySelect = document.getElementById("add-challenge-category");
      const category = categorySelect ? categorySelect.value : "general";
      const recurrenceSelect = document.getElementById("add-challenge-recurrence");
      const recurrence = recurrenceSelect ? recurrenceSelect.value : "none";
      const dateInput = document.getElementById("add-challenge-date");
      const scheduledDate = dateInput && dateInput.value ? dateInput.value : getTodayDateString();
      if (!isValidDateString(scheduledDate)) {
        errorEl.textContent = "Choose a valid date for this challenge.";
        dateInput?.focus();
        return;
      }

      const added = addChallenge(result.value, difficulty, scheduledDate, category, recurrence);
      if (!added) return;
      renderView();
    });

    const input = document.getElementById("add-challenge-input");
    const counterEl = document.getElementById("add-challenge-counter");
    if (input && counterEl) {
      input.addEventListener("input", () => {
        updateCharCounter(input, counterEl, VALIDATION_RULES.challengeTitle.maxLength);
      });
    }
  }

  const searchInput = document.getElementById("search-input");
  if (searchInput) {
    // Create singleton debounced function if it doesn't exist
    if (!debouncedSearchRerender) {
      debouncedSearchRerender = debounce(() => {
        renderView();
        const newSearchInput = document.getElementById("search-input");
        if (newSearchInput) {
          newSearchInput.focus();
          newSearchInput.setSelectionRange(searchQuery.length, searchQuery.length);
        }
      }, CONFIG.SEARCH_DEBOUNCE_MS);
    }

    searchInput.addEventListener("input", (e) => {
      searchQuery = e.target.value;
      debouncedSearchRerender();
    });
  }

  const filterBtns = document.querySelectorAll(".filter-btn");
  filterBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.filter) {
        statusFilter = btn.dataset.filter;
      } else if (btn.dataset.dueFilter) {
        dueFilter = btn.dataset.dueFilter;
      }
      renderView();
    });
  });

  attachChallengeListDelegation("challenge-list");
}

// -------------------------------------
// Wire up the profile view after it's rendered
// -------------------------------------
function attachProfileHandlers() {
  document.querySelectorAll("[data-profile-best-day]").forEach((button) => {
    button.addEventListener("click", () => openCalendarDay(button.dataset.profileBestDay));
  });

  const summaryMonthSelect = document.getElementById("profile-monthly-summary-month");
  if (summaryMonthSelect) {
    summaryMonthSelect.addEventListener("change", () => {
      profileSummaryMonth = summaryMonthSelect.value;
      renderView();
    });
  }

  const enableMonthlyNotifications = document.querySelector("[data-enable-monthly-notifications]");
  if (enableMonthlyNotifications) {
    enableMonthlyNotifications.addEventListener("click", async () => {
      if (typeof Notification === "undefined") {
        showToast("System notifications are not supported in this browser.", "info");
        return;
      }
      let permission;
      try {
        permission = await Notification.requestPermission();
      } catch (error) {
        console.error("Could not request monthly summary notification permission:", error);
        showToast("Questify could not request notification permission.");
        return;
      }
      if (permission !== "granted") {
        showToast("Allow notifications in your browser settings to receive system alerts.", "info");
        renderView();
        return;
      }
      const selectedSummary = (state.monthlySummaries || [])
        .find((summary) => summary.id === profileSummaryMonth) || state.monthlySummaries?.[0];
      if (selectedSummary) {
        const monthLabel = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" })
          .format(new Date(`${selectedSummary.startDate}T00:00:00`));
        const delivered = await showSystemNotification(
          "Questify · Monthly summary",
          `Your ${monthLabel} report is ready in Profile.`,
          `questify-monthly-summary-${selectedSummary.id}`,
          { url: "./#profile" }
        );
        if (delivered) selectedSummary.systemNotificationSentAt = new Date().toISOString();
        saveState();
      }
      showToast("System alerts are enabled.", "success");
      renderView();
    });
  }

  const editBtn = document.getElementById("edit-name-btn");
  if (editBtn) {
    editBtn.addEventListener("click", () => {
      isEditingName = true;
      renderView();
    });
  }

  const editForm = document.getElementById("edit-name-form");
  if (editForm) {
    editForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const input = document.getElementById("edit-name-input");
      const errorEl = document.getElementById("edit-name-error");

      const result = validateText(input.value, {
        ...VALIDATION_RULES.userName,
        fieldName: "Name",
      });

      if (!result.isValid) {
        errorEl.textContent = result.errorMessage;
        input.classList.add("input-error");
        return;
      }

      state.user.name = result.value;
      saveState();
      isEditingName = false;
      renderView();
    });
  }
}

function setAppUpdateStatus(message) {
  const status = document.getElementById("update-app-status");
  if (status) status.textContent = message;
}

function closeAppUpdatePrompt() {
  if (!appUpdatePrompt) return;
  if (appUpdatePrompt.open) appUpdatePrompt.close();
  appUpdatePrompt.remove();
  appUpdatePrompt = null;
}

function getLastUpdatePromptDismissedAt() {
  try {
    const stored = Number(localStorage.getItem(UPDATE_REMINDER_STORAGE_KEY));
    return Number.isFinite(stored) ? stored : 0;
  } catch (error) {
    console.error("Could not read the app update reminder schedule:", error);
    return 0;
  }
}

function rememberUpdatePromptDismissal() {
  try {
    localStorage.setItem(UPDATE_REMINDER_STORAGE_KEY, String(Date.now()));
  } catch (error) {
    console.error("Could not save the app update reminder schedule:", error);
    showToast("Questify could not save your update reminder preference.");
  }
}

function maybeShowAvailableAppUpdate(registration, isNewDeployment = false) {
  if (!registration?.waiting || appUpdatePrompt || document.visibilityState === "hidden") return;
  const lastDismissedAt = getLastUpdatePromptDismissedAt();
  if (!isNewDeployment && lastDismissedAt &&
      Date.now() - lastDismissedAt < UPDATE_REMINDER_INTERVAL_MS) return;
  showAppUpdatePrompt(registration, null);
}

function initPullToRefresh() {
  const indicator = document.getElementById("pull-refresh-indicator");
  const label = indicator?.querySelector(".pull-refresh-indicator__label");
  if (!indicator || !label || !mainEl) return;

  let gesture = null;
  const ignoredTargets = [
    "a",
    "button",
    "input",
    "textarea",
    "select",
    "[contenteditable='true']",
    "[role='dialog']",
    "[data-pull-refresh-ignore]",
  ].join(",");

  const resetIndicator = () => {
    gesture = null;
    indicator.classList.remove("is-visible", "is-ready", "is-refreshing");
    indicator.style.setProperty("--pull-progress", "0%");
    indicator.setAttribute("aria-hidden", "true");
    label.textContent = "Pull to refresh";
  };

  const hasScrollableAncestor = (target) => {
    for (let element = target; element && element !== mainEl; element = element.parentElement) {
      const style = getComputedStyle(element);
      if (/(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight) {
        return true;
      }
    }
    return false;
  };
  const isAtTop = () => window.scrollY <= 0 && mainEl.scrollTop <= 0;

  document.addEventListener("touchstart", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (event.touches.length !== 1 || !isAtTop() ||
        !target || !mainEl.contains(target) ||
        target.closest(ignoredTargets) || hasScrollableAncestor(target)) {
      gesture = null;
      return;
    }

    const touch = event.touches[0];
    gesture = {
      startX: touch.clientX,
      startY: touch.clientY,
      ready: false,
    };
  }, { passive: true });

  document.addEventListener("touchmove", (event) => {
    if (!gesture) return;
    if (event.touches.length !== 1) {
      resetIndicator();
      return;
    }
    const touch = event.touches[0];
    const deltaX = touch.clientX - gesture.startX;
    const deltaY = touch.clientY - gesture.startY;
    if (!isAtTop() || deltaY <= 0 || Math.abs(deltaX) > Math.abs(deltaY)) {
      resetIndicator();
      return;
    }
    event.preventDefault();
    if (deltaY < 8) return;

    const progress = Math.min(deltaY / CONFIG.PULL_REFRESH_THRESHOLD_PX, 1);
    gesture.ready = progress >= 1;
    indicator.style.setProperty("--pull-progress", `${progress * 100}%`);
    indicator.classList.add("is-visible");
    indicator.classList.toggle("is-ready", gesture.ready);
    indicator.setAttribute("aria-hidden", "false");
    label.textContent = gesture.ready ? "Release to refresh" : "Pull to refresh";
  }, { passive: false });

  document.addEventListener("touchend", (event) => {
    if (!gesture) return;
    if (event.touches.length > 0) {
      resetIndicator();
      return;
    }
    const shouldRefresh = gesture.ready;
    gesture = null;
    if (!shouldRefresh) {
      resetIndicator();
      return;
    }

    indicator.classList.add("is-visible", "is-refreshing");
    indicator.classList.remove("is-ready");
    indicator.setAttribute("aria-hidden", "false");
    label.textContent = "Refreshing…";
    window.setTimeout(() => window.location.reload(), 180);
  }, { passive: true });

  document.addEventListener("touchcancel", resetIndicator, { passive: true });
}

async function checkForAvailableAppUpdate(registration) {
  if (!registration) return;
  if (registration.waiting) {
    maybeShowAvailableAppUpdate(registration);
    return;
  }
  if (!navigator.onLine || Date.now() - lastBackgroundUpdateCheckAt < 5 * 60 * 1000) return;
  lastBackgroundUpdateCheckAt = Date.now();
  try {
    await registration.update();
    if (registration.waiting) maybeShowAvailableAppUpdate(registration, true);
  } catch (error) {
    console.warn("Background check for a Questify update failed:", error);
  }
}

function initServiceWorkerUpdateNotifications() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.ready.then((registration) => {
    appUpdateRegistration = registration;

    const watchInstallingWorker = (worker) => {
      if (!worker) return;
      worker.addEventListener("statechange", () => {
        if (worker.state === "installed" && navigator.serviceWorker.controller) {
          window.setTimeout(() => {
            if (registration.waiting === worker) maybeShowAvailableAppUpdate(registration, true);
          }, 0);
        } else if (worker.state === "redundant") {
          console.warn("A Questify update worker became redundant before it could be installed.");
        }
      });
    };

    registration.addEventListener("updatefound", () => {
      watchInstallingWorker(registration.installing);
    });
    watchInstallingWorker(registration.installing);
    maybeShowAvailableAppUpdate(registration);

    const checkForUpdates = () => checkForAvailableAppUpdate(registration);
    window.addEventListener("online", checkForUpdates);
    window.addEventListener("focus", checkForUpdates);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") checkForUpdates();
    });
    checkForUpdates();

    if (!appUpdateCheckIntervalId) {
      appUpdateCheckIntervalId = setInterval(checkForUpdates, UPDATE_CHECK_INTERVAL_MS);
    }
    if (!appUpdateReminderIntervalId) {
      appUpdateReminderIntervalId = setInterval(
        () => maybeShowAvailableAppUpdate(appUpdateRegistration),
        60 * 60 * 1000
      );
    }
  }).catch((error) => {
    console.warn("Could not initialize Questify deployment notifications:", error);
  });
}

function activateAppUpdate(registration, button) {
  const waitingWorker = registration.waiting;
  if (!waitingWorker) {
    closeAppUpdatePrompt();
    setAppUpdateStatus("The update is no longer waiting. Check again to see the current version.");
    if (button) {
      button.disabled = false;
      button.textContent = "Check for updates";
    }
    return;
  }

  shouldReloadForAppUpdate = true;
  setAppUpdateStatus("Installing update… Questify will reload when it is ready.");
  if (button) {
    button.disabled = true;
    button.textContent = "Updating…";
  }
  closeAppUpdatePrompt();
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (appUpdateActivationTimeoutId) clearTimeout(appUpdateActivationTimeoutId);
    appUpdateActivationTimeoutId = null;
    if (shouldReloadForAppUpdate) window.location.reload();
  }, { once: true });
  waitingWorker.postMessage({ type: "SKIP_WAITING" });
  appUpdateActivationTimeoutId = setTimeout(() => {
    shouldReloadForAppUpdate = false;
    appUpdateActivationTimeoutId = null;
    setAppUpdateStatus("The update did not finish activating. You can keep using this version and try again.");
    if (button) {
      button.disabled = false;
      button.textContent = "Check for updates";
    }
  }, 30000);
}

function showAppUpdatePrompt(registration, button) {
  appUpdateRegistration = registration;
  closeAppUpdatePrompt();
  if (button) {
    button.disabled = false;
    button.textContent = "Check for updates";
  }
  appUpdatePrompt = document.createElement("dialog");
  appUpdatePrompt.className = "app-update-dialog";
  appUpdatePrompt.setAttribute("aria-labelledby", "app-update-dialog-title");
  appUpdatePrompt.innerHTML = `
    <div class="app-update-dialog__icon" aria-hidden="true">↻</div>
    <p class="dashboard-section__eyebrow">A FRESH QUESTIFY IS READY</p>
    <h2 id="app-update-dialog-title">Update available</h2>
    <p>A newer deployment is ready. Update now to load it, or keep using this version and update later from Settings.</p>
    <div class="app-update-dialog__actions">
      <button type="button" class="btn-secondary" data-update-keep>Keep using this version</button>
      <button type="button" class="btn" data-update-accept>Update now</button>
    </div>
  `;
  document.body.append(appUpdatePrompt);
  appUpdatePrompt.querySelector("[data-update-keep]")?.addEventListener("click", () => {
    closeAppUpdatePrompt();
    rememberUpdatePromptDismissal();
    setAppUpdateStatus("Update available. You can keep using this version and update later from Settings.");
    if (button) {
      button.disabled = false;
      button.textContent = "Check for updates";
    }
  });
  appUpdatePrompt.querySelector("[data-update-accept]")?.addEventListener("click", () => {
    activateAppUpdate(registration, button);
  });
  appUpdatePrompt.addEventListener("cancel", (event) => {
    event.preventDefault();
    appUpdatePrompt.querySelector("[data-update-keep]")?.click();
  });
  appUpdatePrompt.showModal();
  appUpdatePrompt.querySelector("[data-update-accept]")?.focus();
}

function waitForServiceWorkerInstall(worker) {
  if (worker.state === "redundant") {
    return Promise.reject(new Error("Questify couldn't install the update. Check your connection and try again."));
  }
  if (["installed", "activated"].includes(worker.state)) return Promise.resolve(worker);
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      worker.removeEventListener("statechange", handleStateChange);
      reject(new Error("Questify's update is taking longer than expected. Please try again."));
    }, 30000);
    const handleStateChange = () => {
      if (!["installed", "activated", "redundant"].includes(worker.state)) return;
      clearTimeout(timeoutId);
      worker.removeEventListener("statechange", handleStateChange);
      if (worker.state === "redundant") {
        reject(new Error("Questify couldn't install the update. Check your connection and try again."));
      } else {
        resolve(worker);
      }
    };
    worker.addEventListener("statechange", handleStateChange);
  });
}

async function waitForWaitingServiceWorker(registration, worker) {
  const deadline = Date.now() + 5000;
  while (registration.waiting !== worker && worker.state === "installed" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (registration.waiting !== worker) {
    throw new Error("The update was downloaded but is not ready yet. Please check again in a moment.");
  }
}

async function updateApp(button) {
  button.disabled = true;
  button.textContent = "Checking…";
  setAppUpdateStatus("Checking for a newer Questify deployment…");

  try {
    if (!navigator.onLine) throw new Error("An internet connection is required to check for updates.");
    if (!("serviceWorker" in navigator)) throw new Error("Service workers are not supported in this browser.");

    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration) throw new Error("Questify is not installed as a service worker on this browser.");

    if (!registration.waiting) {
      await registration.update();
      const installing = registration.installing;
      if (installing) {
        await waitForServiceWorkerInstall(installing);
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          await waitForWaitingServiceWorker(registration, installing);
        }
      }
    }

    if (registration.waiting) {
      setAppUpdateStatus("A newer version is ready for you to review.");
      showAppUpdatePrompt(registration, button);
      return;
    }

    setAppUpdateStatus("You're up to date. No newer Questify deployment is available.");
    button.disabled = false;
    button.textContent = "Check for updates";
  } catch (error) {
    console.error("Failed to check for Questify updates:", error);
    const message = error instanceof Error ? error.message : "Questify couldn't check for updates.";
    setAppUpdateStatus(message);
    button.disabled = false;
    button.textContent = "Try again";
    showToast(escapeHTML(message));
  }
}

// -------------------------------------
// Wire up the settings view after it's rendered
// -------------------------------------
function setDataBackupStatus(message, isError = false) {
  const status = document.getElementById("data-backup-status");
  if (!status) return;
  status.textContent = message;
  status.classList.toggle("error-text", isError);
}

function exportQuestifyData() {
  try {
    const exportedAt = new Date();
    const backup = {
      format: "questify-backup",
      version: 1,
      exportedAt: exportedAt.toISOString(),
      state,
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `questify-backup-${exportedAt.toISOString().slice(0, 10)}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setDataBackupStatus("Backup downloaded.");
  } catch (error) {
    console.error("Could not export Questify data:", error);
    setDataBackupStatus("Questify couldn't create the backup. Please try again.", true);
  }
}

function getImportedQuestifyState(parsedData) {
  const isRecord = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));
  if (!parsedData || typeof parsedData !== "object" || Array.isArray(parsedData)) {
    throw new Error("The selected file is not a Questify backup.");
  }
  if (parsedData.format === "questify-backup" && parsedData.version !== 1) {
    throw new Error("This Questify backup version is not supported.");
  }

  const importedState = parsedData.format === "questify-backup" ? parsedData.state : parsedData;
  if (!isRecord(importedState) || !isRecord(importedState.user) ||
      !Array.isArray(importedState.challenges) ||
      !importedState.challenges.every(isRecord)) {
    throw new Error("The selected file doesn't contain valid Questify data.");
  }
  if (importedState.user.name !== undefined && typeof importedState.user.name !== "string") {
    throw new Error("The backup contains an invalid profile name.");
  }
  if (importedState.preferences !== undefined && !isRecord(importedState.preferences)) {
    throw new Error("The backup contains invalid settings.");
  }
  for (const key of ["habits", "notes", "habitXpLedger", "notifications"]) {
    if (importedState[key] !== undefined &&
        (!Array.isArray(importedState[key]) || !importedState[key].every(isRecord))) {
      throw new Error(`The backup contains invalid ${key} data.`);
    }
  }
  if (importedState.unlockedBadgeIds !== undefined &&
      (!Array.isArray(importedState.unlockedBadgeIds) ||
       !importedState.unlockedBadgeIds.every((id) => typeof id === "string"))) {
    throw new Error("The backup contains invalid badge data.");
  }
  return importedState;
}

async function importQuestifyData(file) {
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) {
    setDataBackupStatus("That file is too large to import (maximum 5 MB).", true);
    return;
  }

  try {
    const parsedData = JSON.parse(await file.text());
    const importedState = getImportedQuestifyState(parsedData);
    if (!window.confirm("Import this backup and replace the Questify data currently saved on this device? This cannot be undone.")) {
      setDataBackupStatus("Import cancelled. Your current data is unchanged.");
      return;
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(importedState));
    lockInStateChannel?.postMessage({ type: "state-updated" });
    setDataBackupStatus("Backup imported. Reloading Questify…");
    window.setTimeout(() => window.location.reload(), 300);
  } catch (error) {
    console.error("Could not import Questify data:", error);
    setDataBackupStatus(
      error instanceof SyntaxError
        ? "That file isn't valid JSON. Choose a Questify backup file and try again."
        : error instanceof Error
        ? error.name === "QuotaExceededError"
          ? "This backup is too large for the browser's available storage. Your current data is unchanged."
          : error.message
        : "Questify couldn't import that file. Your current data is unchanged.",
      true
    );
  }
}

function attachSettingsHandlers() {
  const installDialog = document.getElementById("install-app-dialog");
  const closeInstallDialog = (restoreFocus = true) => {
    isConfirmingAppInstall = false;
    if (installDialog?.open) installDialog.close();
    else installDialog?.removeAttribute("open");
    renderView();
    if (restoreFocus) document.getElementById("install-app-btn")?.focus();
  };
  if (installDialog) {
    if (typeof installDialog.showModal === "function" && !installDialog.open) {
      installDialog.showModal();
      document.getElementById("cancel-install-app-btn")?.focus();
    } else if (!installDialog.open) {
      installDialog.setAttribute("open", "");
    }
    installDialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      closeInstallDialog();
    });
    installDialog.addEventListener("click", (event) => {
      if (event.target === installDialog) closeInstallDialog();
    });
  }

  document.getElementById("export-data-btn")?.addEventListener("click", exportQuestifyData);
  document.getElementById("settings-sync-devices-btn")?.addEventListener("click", () => navigateTo("sync"));

  const importDataButton = document.getElementById("import-data-btn");
  const importDataInput = document.getElementById("import-data-file");
  if (importDataButton && importDataInput) {
    importDataButton.addEventListener("click", () => importDataInput.click());
    importDataInput.addEventListener("change", async () => {
      await importQuestifyData(importDataInput.files?.[0]);
      importDataInput.value = "";
    });
  }

  document.querySelectorAll("[data-navigation-mode]").forEach((button) => {
    button.addEventListener("click", () => {
      state.preferences.navigationMode = button.dataset.navigationMode;
      saveState();
      applyNavigationLayout();
      renderView();
    });
  });

  [
    { id: "font-family-choice", key: "fontFamily", values: ["theme", "system", "rounded", "serif"] },
    { id: "text-size-choice", key: "textSize", values: ["small", "standard", "large"] },
    { id: "week-start-choice", key: "weekStart", values: ["sunday", "monday"] },
  ].forEach(({ id, key, values }) => {
    const control = document.getElementById(id);
    control?.addEventListener("change", () => {
      if (!values.includes(control.value)) {
        console.error(`Cannot apply invalid ${key} preference: "${control.value}".`);
        control.value = state.preferences[key];
        return;
      }
      state.preferences[key] = control.value;
      saveState();
      applyTheme();
      renderView();
      (document.getElementById(`mobile-select-trigger-${id}`) || document.getElementById(id))?.focus();
    });
  });

  document.getElementById("replay-tour-btn")?.addEventListener("click", startProductTour);

  document.getElementById("install-app-btn")?.addEventListener("click", () => {
    isConfirmingAppInstall = true;
    renderView();
  });

  document.getElementById("cancel-install-app-btn")?.addEventListener("click", () => {
    closeInstallDialog();
  });

  document.getElementById("confirm-install-app-btn")?.addEventListener("click", async () => {
    const installPrompt = deferredInstallPrompt;
    if (!installPrompt) {
      closeInstallDialog();
      return;
    }

    isConfirmingAppInstall = false;
    if (installDialog?.open) installDialog.close();
    else installDialog?.removeAttribute("open");
    deferredInstallPrompt = null;
    isAppInstallPending = true;
    try {
      await installPrompt.prompt();
      const choice = await installPrompt.userChoice;
      if (choice.outcome === "accepted") {
        showToast("Installation started.", "success");
      } else {
        isAppInstallPending = false;
      }
    } catch (error) {
      isAppInstallPending = false;
      console.error("Could not open the Questify installation prompt.", error);
      showToast("Questify could not open the installation prompt.", "error");
    }
    renderView();
  });

  const updateAppBtn = document.getElementById("update-app-btn");
  if (updateAppBtn) {
    updateAppBtn.addEventListener("click", () => updateApp(updateAppBtn));
  }

  document.querySelectorAll("[data-theme-choice]").forEach((themeButton) => {
    themeButton.addEventListener("click", () => setTheme(themeButton.dataset.themeChoice));
  });

  const goalInput = document.getElementById("daily-goal-input");
  if (goalInput) {
    goalInput.addEventListener("change", () => {
      setDailyGoal(goalInput.value);
      renderView();
    });
  }

  const soundSwitch = document.getElementById("sound-switch");
  if (soundSwitch) {
    const toggleSound = () => {
      state.preferences.soundEnabled = !state.preferences.soundEnabled;
      saveState();
      if (state.preferences.soundEnabled) playTone(660, 0, 0.12);
      renderView();
    };
    soundSwitch.addEventListener("click", toggleSound);
    soundSwitch.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleSound();
      }
    });
  }

  const hapticsSwitch = document.getElementById("haptics-switch");
  if (hapticsSwitch) {
    const toggleHaptics = () => {
      state.preferences.hapticsEnabled = !state.preferences.hapticsEnabled;
      saveState();
      if (state.preferences.hapticsEnabled) vibrateDevice(30);
      renderView();
    };
    hapticsSwitch.addEventListener("click", toggleHaptics);
    hapticsSwitch.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleHaptics();
      }
    });
  }

  const remindersSwitch = document.getElementById("reminders-switch");
  if (remindersSwitch) {
    const toggleReminders = async () => {
      if (state.preferences.remindersEnabled) {
        const disabled = await disableReminders();
        renderView();
        if (!disabled) return;
      } else {
        const granted = await enableReminders();
        renderView();
        if (granted) {
          showToast("Daily reminders enabled.");
        } else {
          const message = typeof Notification === "undefined"
            ? "Notifications aren't supported on this browser."
            : Notification.permission === "denied"
            ? "Notifications are blocked. Allow them for Questify in your browser settings."
            : "Reminders need browser notification permission to work.";
          showToast(message);
        }
      }
    };
    remindersSwitch.addEventListener("click", toggleReminders);
    remindersSwitch.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleReminders();
      }
    });
  }

  const automaticBreaksSwitch = document.getElementById("automatic-lockin-breaks-switch");
  if (automaticBreaksSwitch) {
    const toggleAutomaticBreaks = () => {
      setAutomaticLockInBreaksEnabled(!state.preferences.automaticLockInBreaksEnabled);
      renderView();
    };
    automaticBreaksSwitch.addEventListener("click", toggleAutomaticBreaks);
    automaticBreaksSwitch.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggleAutomaticBreaks();
      }
    });
  }

  const blockNotificationsSwitch = document.getElementById("block-notifications-switch");
  if (blockNotificationsSwitch) {
    const toggleBlockNotifications = () => {
      setBlockNotificationsDuringLockIn(!state.preferences.blockNotificationsDuringLockIn);
      renderView();
    };
    blockNotificationsSwitch.addEventListener("click", toggleBlockNotifications);
    blockNotificationsSwitch.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggleBlockNotifications();
      }
    });
  }

  const pastHabitEditsSwitch = document.getElementById("allow-past-habit-edits-switch");
  if (pastHabitEditsSwitch) {
    const togglePastHabitEdits = () => {
      state.preferences.allowPastHabitEdits = !state.preferences.allowPastHabitEdits;
      saveState();
      const enabled = state.preferences.allowPastHabitEdits;
      renderView();
      showToast(enabled ? "Past habit check-ins enabled." : "Past habit check-ins disabled.", "info");
    };
    pastHabitEditsSwitch.addEventListener("click", togglePastHabitEdits);
    pastHabitEditsSwitch.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        togglePastHabitEdits();
      }
    });
  }

  const floatingTransparencySwitch = document.getElementById("floating-transparency-switch");
  if (floatingTransparencySwitch) {
    const toggleFloatingTransparency = () => {
      state.preferences.floatingWindowsTransparent = !state.preferences.floatingWindowsTransparent;
      saveState();
      lockInPictureInPictureWindow?.document.body.classList.toggle(
        "is-floating-transparent",
        state.preferences.floatingWindowsTransparent
      );
      renderView();
    };
    floatingTransparencySwitch.addEventListener("click", toggleFloatingTransparency);
    floatingTransparencySwitch.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggleFloatingTransparency();
      }
    });
  }

  const resetBtn = document.getElementById("reset-data-btn");
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      isConfirmingReset = true;
      renderView();
    });
  }

  const confirmResetBtn = document.getElementById("confirm-reset-btn");
  if (confirmResetBtn) {
    confirmResetBtn.addEventListener("click", () => {
      resetAllData();
    });
  }

  const cancelResetBtn = document.getElementById("cancel-reset-btn");
  if (cancelResetBtn) {
    cancelResetBtn.addEventListener("click", () => {
      isConfirmingReset = false;
      renderView();
    });
  }

  document.querySelectorAll("[data-export-before-loss]").forEach((button) => {
    button.addEventListener("click", exportQuestifyData);
  });

  document.querySelectorAll("[data-loss-confirm]").forEach((button) => {
    button.addEventListener("click", () => {
      if (button.dataset.lossConfirm === "logout") logout();
    });
  });

  document.querySelectorAll("[data-loss-cancel]").forEach((button) => {
    button.addEventListener("click", () => {
      isConfirmingLogout = false;
      confirmingChallengeDeleteSeriesId = null;
      renderView();
    });
  });

  const logoutBtn = document.getElementById("logout-btn");
  if (logoutBtn) {
    logoutBtn.addEventListener("click", () => {
      isConfirmingLogout = true;
      renderView();
    });
  }
}

// -------------------------------------
// Wire up the login form after it's rendered
// -------------------------------------
function attachLoginFormHandler() {
  const form = document.getElementById("login-form");
  if (!form) return;

  const input = document.getElementById("login-name-input");
  const errorEl = document.getElementById("login-error");
  if (!input || !errorEl) return;

  input.addEventListener("input", () => {
    if (input.getAttribute("aria-invalid") !== "true") return;
    const result = validateText(input.value, {
      ...VALIDATION_RULES.userName,
      fieldName: "Name",
    });
    if (result.isValid) {
      errorEl.textContent = "";
      input.setAttribute("aria-invalid", "false");
      input.classList.remove("input-error");
    }
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const result = validateText(input.value, {
      ...VALIDATION_RULES.userName,
      fieldName: "Name",
    });

    if (!result.isValid) {
      errorEl.textContent = result.errorMessage;
      input.setAttribute("aria-invalid", "true");
      input.classList.add("input-error");
      input.focus();
      return;
    }

    errorEl.textContent = "";
    input.setAttribute("aria-invalid", "false");
    input.classList.remove("input-error");
    completeOnboarding(result.value);
    initNotifBell();
    tourStep = 0;
    if (state.user.hasSeenTour) {
      navigateTo(isCurrentPolicyAccepted() ? "dashboard" : "consent");
    } else {
      startProductTour();
    }
  });
}

function attachConsentHandler() {
  const form = document.getElementById("consent-form");
  if (!form) return;
  const checkbox = form.querySelector('input[type="checkbox"]');
  const error = document.getElementById("consent-error");

  checkbox?.addEventListener("change", () => {
    if (!error.textContent) return;
    checkbox.setAttribute("aria-invalid", String(!checkbox.checked));
    checkbox.closest(".consent-check")?.classList.toggle("is-invalid", !checkbox.checked);
    error.textContent = checkbox.checked
      ? ""
      : "Agree to both policies before continuing.";
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const accepted = Boolean(checkbox?.checked);
    checkbox?.setAttribute("aria-invalid", String(!accepted));
    checkbox?.closest(".consent-check")?.classList.toggle("is-invalid", !accepted);
    if (!accepted) {
      error.textContent = "Agree to both policies before continuing.";
      checkbox?.focus();
      return;
    }
    error.textContent = "";
    acceptCurrentPolicies();
  });
}

function renderAppFloatingWidgets() {
  if (isLockInFocusWindow || isStickyNoteWindow) return "";
  const active = getActiveLockIn();
  const timerWidget = getFloatingWidget("timer");
  const noteWidget = getFloatingWidget("note");
  const timerHTML = timerWidget?.mode === "app" &&
      timerWidget.ownerId === appWindowId && active && timerWidget.id === active.id
    ? `
      <aside class="app-floating-widget app-floating-timer card" style="${getFloatingWidgetPositionStyle(timerWidget)}" aria-label="Pinned Lock In timer">
        <div class="app-floating-widget__header" data-floating-widget-drag-handle="timer">
          <span class="dashboard-section__eyebrow">QUESTIFY FOCUS</span>
          <button type="button" class="app-floating-widget__close" data-floating-widget-close="timer" aria-label="Unpin timer">×</button>
        </div>
        <strong class="app-floating-timer__title">${escapeHTML(active.title)}</strong>
        <span id="floating-lockin-timer-value" class="app-floating-timer__time"></span>
        <div class="app-floating-timer__actions">
          <button type="button" class="btn-secondary btn-sm" data-floating-timer-pause>${active.isPaused ? "Resume" : "Pause"}</button>
          <button type="button" class="btn-secondary btn-sm" data-floating-timer-add-time>+10 min</button>
        </div>
      </aside>
    `
    : "";
  let noteHTML = "";

  if (noteWidget?.mode === "app" && noteWidget.ownerId === appWindowId) {
    if (noteWidget.kind === "session" && active?.id === noteWidget.id) {
      const color = /^#[0-9a-f]{6}$/i.test(active.sessionNoteColor || "")
        ? active.sessionNoteColor
        : "#fff1a8";
      noteHTML = `
        <aside class="app-floating-widget app-floating-note card" style="--lockin-note-color:${color};--lockin-note-ink:${getLockInNoteInk(color)};${getFloatingWidgetPositionStyle(noteWidget)}" aria-label="Pinned Lock In note">
          <div class="app-floating-widget__header" data-floating-widget-drag-handle="note">
            <label for="floating-session-note-content">SESSION NOTE</label>
            <button type="button" class="app-floating-widget__close" data-floating-widget-close="note" aria-label="Unpin note">×</button>
          </div>
          <textarea id="floating-session-note-content" maxlength="500" placeholder="Keep your next thought here…">${escapeHTML(active.sessionNote || "")}</textarea>
          <span class="app-floating-widget__caption">Session only · saved automatically</span>
        </aside>
      `;
    } else if (noteWidget.kind === "saved") {
      const note = state.notes.find((item) => item.id === noteWidget.id);
      if (note) {
        const color = /^#[0-9a-f]{6}$/i.test(note.color || "") ? note.color : "#fff1a8";
        noteHTML = `
          <aside class="app-floating-widget app-floating-note card" style="--lockin-note-color:${color};--lockin-note-ink:${getLockInNoteInk(color)};${getFloatingWidgetPositionStyle(noteWidget)}" aria-label="Pinned sticky note">
              <div class="app-floating-widget__header" data-floating-widget-drag-handle="note">
              <label for="floating-saved-note-content">${escapeHTML(note.title || "STICKY NOTE")}</label>
              <button type="button" class="app-floating-widget__close" data-floating-widget-close="note" aria-label="Unpin note">×</button>
            </div>
            <textarea id="floating-saved-note-content" maxlength="2000" placeholder="Write a thought…">${escapeHTML(note.content || "")}</textarea>
            <span class="app-floating-widget__caption">Saved note · edits sync automatically</span>
          </aside>
        `;
      }
    }
  }
  return `${timerHTML}${noteHTML}`;
}

function getFloatingWidgetPositionStyle(widget) {
  if (!Number.isFinite(widget?.left) || !Number.isFinite(widget?.top)) return "";
  const widgetWidth = Math.min(310, window.innerWidth - 16);
  const left = Math.max(8, Math.min(window.innerWidth - widgetWidth - 8, widget.left));
  const top = Math.max(8, Math.min(window.innerHeight - 80, widget.top));
  return `left:${left}px;top:${top}px;right:auto;bottom:auto;`;
}

function preventFloatingWidgetOverlap(movingKind) {
  const otherKind = movingKind === "timer" ? "note" : "timer";
  const moving = document.querySelector(`.app-floating-${movingKind}`);
  const other = document.querySelector(`.app-floating-${otherKind}`);
  const storedOther = getFloatingWidget(otherKind);
  if (!moving || !other || storedOther?.ownerId !== appWindowId) return;

  const getWidgetBounds = (widget) => ({
    left: widget.offsetLeft,
    top: widget.offsetTop,
    right: widget.offsetLeft + widget.offsetWidth,
    bottom: widget.offsetTop + widget.offsetHeight,
    width: widget.offsetWidth,
    height: widget.offsetHeight,
  });
  const movingRect = getWidgetBounds(moving);
  const otherRect = getWidgetBounds(other);
  const overlaps = (a, b) => a.left < b.right && a.right > b.left &&
    a.top < b.bottom && a.bottom > b.top;
  if (!overlaps(movingRect, otherRect)) return;

  const margin = 10;
  const candidates = [
    { left: movingRect.left, top: movingRect.top - otherRect.height - margin },
    { left: movingRect.left, top: movingRect.bottom + margin },
    { left: movingRect.left - otherRect.width - margin, top: movingRect.top },
    { left: movingRect.right + margin, top: movingRect.top },
    { left: 8, top: 8 },
    { left: window.innerWidth - otherRect.width - 8, top: 8 },
    { left: 8, top: window.innerHeight - otherRect.height - 8 },
    { left: window.innerWidth - otherRect.width - 8, top: window.innerHeight - otherRect.height - 8 },
  ].filter((candidate) =>
    candidate.left >= 8 && candidate.top >= 8 &&
    candidate.left + otherRect.width <= window.innerWidth - 8 &&
    candidate.top + otherRect.height <= window.innerHeight - 8 &&
    !overlaps(movingRect, {
      left: candidate.left,
      top: candidate.top,
      right: candidate.left + otherRect.width,
      bottom: candidate.top + otherRect.height,
    })
  );
  if (!candidates.length) return;
  candidates.sort((a, b) =>
    Math.hypot(a.left - otherRect.left, a.top - otherRect.top) -
    Math.hypot(b.left - otherRect.left, b.top - otherRect.top)
  );
  const position = candidates[0];
  other.style.left = `${position.left}px`;
  other.style.top = `${position.top}px`;
  other.style.right = "auto";
  other.style.bottom = "auto";
  setFloatingWidget(otherKind, { ...storedOther, left: position.left, top: position.top });
}

function constrainAppFloatingWidgets() {
  ["timer", "note"].forEach((kind) => {
    const stored = getFloatingWidget(kind);
    if (stored?.ownerId !== appWindowId || stored.mode !== "app") return;
    const widget = document.querySelector(`.app-floating-${kind}`);
    if (!widget) return;
    const width = widget.offsetWidth;
    const height = widget.offsetHeight;
    const currentLeft = widget.offsetLeft;
    const currentTop = widget.offsetTop;
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, currentLeft));
    const top = Math.max(8, Math.min(window.innerHeight - height - 8, currentTop));
    if (Math.abs(left - currentLeft) < 1 && Math.abs(top - currentTop) < 1) return;
    widget.style.left = `${left}px`;
    widget.style.top = `${top}px`;
    widget.style.right = "auto";
    widget.style.bottom = "auto";
    setFloatingWidget(kind, { ...stored, left, top });
  });
  preventFloatingWidgetOverlap("timer");
}

window.addEventListener("resize", constrainAppFloatingWidgets);

function attachAppFloatingWidgetHandlers() {
  attachStickyNoteMenuDismissHandlers();
  document.querySelectorAll("[data-floating-widget-close]").forEach((button) => {
    button.addEventListener("click", () => {
      setFloatingWidget(button.dataset.floatingWidgetClose, null);
      renderView();
    });
  });

  const pauseButton = document.querySelector("[data-floating-timer-pause]");
  if (pauseButton) {
    pauseButton.addEventListener("click", () => {
      const active = getActiveLockIn();
      if (!active) return;
      active.isPaused ? resumeLockIn(active.id) : pauseLockIn(active.id);
      renderView();
    });
  }

  document.querySelector("[data-floating-timer-add-time]")?.addEventListener("click", () => {
    const active = getActiveLockIn();
    if (!active) return;
    addLockInTime(active.id, 10);
    renderView();
  });

  const sessionNoteInput = document.getElementById("floating-session-note-content");
  if (sessionNoteInput) {
    sessionNoteInput.addEventListener("input", () => {
      const active = getActiveLockIn();
      if (!active) return;
      active.sessionNote = sessionNoteInput.value.slice(0, 500);
      saveState();
      syncSessionNoteInput();
      syncSessionNotePictureInPicture();
    });
  }

  const savedNoteInput = document.getElementById("floating-saved-note-content");
  if (savedNoteInput) {
    savedNoteInput.addEventListener("input", () => {
      const noteWidget = getFloatingWidget("note");
      const note = noteWidget?.kind === "saved"
        ? state.notes.find((item) => item.id === noteWidget.id)
        : null;
      if (!note) return;
      note.content = savedNoteInput.value.slice(0, 2000);
      note.updatedAt = new Date().toISOString();
      saveState();
      syncStickyNotePopupEditor(note);
      syncSavedNotePictureInPicture();
    });
  }

  document.querySelectorAll("[data-floating-widget-drag-handle]").forEach((handle) => {
    const widget = handle.closest(".app-floating-widget");
    if (!widget) return;
    let pointerOffsetX = 0;
    let pointerOffsetY = 0;
    let position = null;
    const moveWidget = (event) => {
      if (!position) return;
      const maxLeft = Math.max(8, window.innerWidth - widget.offsetWidth - 8);
      const maxTop = Math.max(8, window.innerHeight - Math.min(widget.offsetHeight, window.innerHeight - 16) - 8);
      position.left = Math.max(8, Math.min(maxLeft, event.clientX - pointerOffsetX));
      position.top = Math.max(8, Math.min(maxTop, event.clientY - pointerOffsetY));
      widget.style.left = `${position.left}px`;
      widget.style.top = `${position.top}px`;
      widget.style.right = "auto";
      widget.style.bottom = "auto";
    };
    const stopMoving = () => {
      if (!position) return;
      handle.removeEventListener("pointermove", moveWidget);
      handle.removeEventListener("pointerup", stopMoving);
      handle.removeEventListener("pointercancel", stopMoving);
      handle.classList.remove("is-dragging");
      try {
        handle.releasePointerCapture(position.pointerId);
      } catch (error) {
        if (error.name !== "NotFoundError") console.error("Could not release floating widget pointer:", error);
      }
      const kind = handle.dataset.floatingWidgetDragHandle;
      const stored = getFloatingWidget(kind);
      if (stored?.ownerId === appWindowId) {
        setFloatingWidget(kind, { ...stored, left: position.left, top: position.top });
        preventFloatingWidgetOverlap(kind);
      }
      position = null;
    };
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || event.target.closest("button, input, textarea, select")) return;
      const rect = widget.getBoundingClientRect();
      position = {
        pointerId: event.pointerId,
        left: rect.left,
        top: rect.top,
      };
      pointerOffsetX = event.clientX - rect.left;
      pointerOffsetY = event.clientY - rect.top;
      handle.classList.add("is-dragging");
      handle.setPointerCapture(event.pointerId);
      handle.addEventListener("pointermove", moveWidget);
      handle.addEventListener("pointerup", stopMoving);
      handle.addEventListener("pointercancel", stopMoving);
      event.preventDefault();
    });
  });
}

const MOBILE_SELECT_MEDIA_QUERY = "(max-width: 767.98px)";
const mobileSelectControls = new WeakMap();
let mobileSelectDialog = null;
let activeMobileSelect = null;
let mobileSelectMediaQuery = null;
let mobileSelectMutationObserver = null;
let mobileSelectId = 0;

function getMobileSelectDialog() {
  if (mobileSelectDialog?.isConnected) return mobileSelectDialog;

  const dialog = document.createElement("dialog");
  if (typeof dialog.showModal !== "function") return null;

  dialog.id = "mobile-select-dialog";
  dialog.className = "mobile-select-dialog";

  const header = document.createElement("div");
  header.className = "mobile-select-dialog__header";

  const title = document.createElement("h2");
  title.id = "mobile-select-dialog-title";

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "mobile-select-dialog__close";
  closeButton.setAttribute("aria-label", "Close options");
  closeButton.textContent = "×";
  closeButton.addEventListener("click", () => dialog.close());

  const options = document.createElement("div");
  options.className = "mobile-select-dialog__options";
  options.setAttribute("role", "listbox");
  options.setAttribute("aria-labelledby", title.id);

  header.append(title, closeButton);
  dialog.append(header, options);
  dialog.setAttribute("aria-labelledby", title.id);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    const active = activeMobileSelect;
    activeMobileSelect = null;
    if (!active) return;
    active.trigger.setAttribute("aria-expanded", "false");
    if (active.trigger.isConnected) active.trigger.focus({ preventScroll: true });
  });
  document.body.appendChild(dialog);
  mobileSelectDialog = dialog;
  return dialog;
}

function getMobileSelectLabel(select) {
  const explicitLabel = select.getAttribute("aria-label");
  if (explicitLabel) return explicitLabel;

  const labels = Array.from(select.labels || []);
  const text = labels.map((label) => {
    const copy = label.cloneNode(true);
    copy.querySelectorAll("select, button").forEach((element) => element.remove());
    return copy.textContent.replace(/\s+/g, " ").trim();
  }).filter(Boolean).join(" ");

  return text || select.getAttribute("name") || "Choose an option";
}

function updateMobileSelectTrigger(select, trigger, label) {
  const selectedOption = select.options[select.selectedIndex];
  const valueLabel = selectedOption?.textContent.trim() || "Choose an option";
  if (trigger.textContent !== valueLabel) trigger.textContent = valueLabel;
  trigger.setAttribute("aria-label", `${label}: ${valueLabel}`);
  trigger.setAttribute("aria-required", String(select.required));
  trigger.setAttribute("aria-invalid", String(select.getAttribute("aria-invalid") === "true"));
  trigger.disabled = select.disabled;
}

function openMobileSelect(select, trigger, label) {
  const dialog = getMobileSelectDialog();
  if (!dialog) {
    select.focus();
    return;
  }

  const title = dialog.querySelector("#mobile-select-dialog-title");
  const optionsContainer = dialog.querySelector(".mobile-select-dialog__options");
  title.textContent = label;
  optionsContainer.replaceChildren();

  let selectedButton = null;
  Array.from(select.options).forEach((option, index) => {
    if (option.hidden) return;

    const optionButton = document.createElement("button");
    const isSelected = select.selectedIndex === index;
    const isGroupDisabled = option.parentElement?.tagName === "OPTGROUP"
      && option.parentElement.disabled;
    optionButton.type = "button";
    optionButton.className = "mobile-select-dialog__option";
    optionButton.setAttribute("role", "option");
    optionButton.setAttribute("aria-selected", String(isSelected));
    optionButton.disabled = option.disabled || isGroupDisabled;
    optionButton.textContent = option.textContent.trim();
    if (isSelected) {
      optionButton.classList.add("is-selected");
      selectedButton = optionButton;
    }

    optionButton.addEventListener("click", () => {
      const changed = select.value !== option.value;
      select.selectedIndex = index;
      updateMobileSelectTrigger(select, trigger, label);
      activeMobileSelect = null;
      trigger.setAttribute("aria-expanded", "false");
      dialog.close();
      trigger.focus({ preventScroll: true });
      if (changed) select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    optionsContainer.appendChild(optionButton);
  });

  activeMobileSelect = { select, trigger };
  trigger.setAttribute("aria-expanded", "true");
  dialog.showModal();
  (selectedButton || optionsContainer.querySelector("button:not(:disabled)"))
    ?.focus({ preventScroll: true });
}

function enhanceMobileSelect(select) {
  const existing = mobileSelectControls.get(select);
  if (existing) {
    updateMobileSelectTrigger(select, existing.trigger, existing.label);
    return;
  }

  const label = getMobileSelectLabel(select);
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = `mobile-select-trigger ${select.className}`.trim();
  trigger.id = select.id
    ? `mobile-select-trigger-${select.id}`
    : `mobile-select-trigger-${++mobileSelectId}`;
  trigger.setAttribute("role", "combobox");
  trigger.setAttribute("aria-haspopup", "dialog");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", "mobile-select-dialog");
  if (select.getAttribute("aria-describedby")) {
    trigger.setAttribute("aria-describedby", select.getAttribute("aria-describedby"));
  }
  if (select.title) trigger.title = select.title;
  trigger.addEventListener("click", () => openMobileSelect(select, trigger, label));
  trigger.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    openMobileSelect(select, trigger, label);
  });

  const labels = Array.from(select.labels || []);
  const labelClickHandlers = labels.map((associatedLabel) => {
    const handler = (event) => {
      if (event.target === trigger || trigger.contains(event.target)) return;
      event.preventDefault();
      trigger.click();
    };
    associatedLabel.addEventListener("click", handler);
    return { label: associatedLabel, handler };
  });
  const originalTabIndex = select.getAttribute("tabindex");
  const originalAriaHidden = select.getAttribute("aria-hidden");
  const updateTrigger = () => updateMobileSelectTrigger(select, trigger, label);

  select.classList.add("mobile-select-source");
  select.setAttribute("aria-hidden", "true");
  select.tabIndex = -1;
  select.addEventListener("change", updateTrigger);
  select.insertAdjacentElement("beforebegin", trigger);
  mobileSelectControls.set(select, {
    trigger,
    label,
    labels: labelClickHandlers,
    updateTrigger,
    originalTabIndex,
    originalAriaHidden,
  });
  updateTrigger();
}

function removeMobileSelectEnhancement(select) {
  const control = mobileSelectControls.get(select);
  if (!control) return;
  if (activeMobileSelect?.select === select) {
    activeMobileSelect = null;
    if (mobileSelectDialog?.open) mobileSelectDialog.close();
  }

  control.labels.forEach(({ label, handler }) => label.removeEventListener("click", handler));
  select.removeEventListener("change", control.updateTrigger);
  select.classList.remove("mobile-select-source");
  if (control.originalTabIndex === null) select.removeAttribute("tabindex");
  else select.setAttribute("tabindex", control.originalTabIndex);
  if (control.originalAriaHidden === null) select.removeAttribute("aria-hidden");
  else select.setAttribute("aria-hidden", control.originalAriaHidden);
  control.trigger.remove();
  mobileSelectControls.delete(select);
}

function syncMobileSelectControls(root = document) {
  if (activeMobileSelect && !activeMobileSelect.select.isConnected) {
    activeMobileSelect = null;
    if (mobileSelectDialog?.open) mobileSelectDialog.close();
  }

  const isMobile = window.matchMedia(MOBILE_SELECT_MEDIA_QUERY).matches;
  Array.from(root.querySelectorAll("select")).forEach((select) => {
    if (isMobile) enhanceMobileSelect(select);
    else removeMobileSelectEnhancement(select);
  });
}

function installMobileSelectEnhancement() {
  if (mobileSelectMediaQuery) return;
  mobileSelectMediaQuery = window.matchMedia(MOBILE_SELECT_MEDIA_QUERY);

  const handleViewportChange = () => syncMobileSelectControls();
  if (mobileSelectMediaQuery.addEventListener) {
    mobileSelectMediaQuery.addEventListener("change", handleViewportChange);
  } else {
    mobileSelectMediaQuery.addListener(handleViewportChange);
  }

  if ("MutationObserver" in window && mainEl) {
    mobileSelectMutationObserver = new MutationObserver(() => syncMobileSelectControls(mainEl));
    mobileSelectMutationObserver.observe(mainEl, { childList: true, subtree: true });
  }
}

// -------------------------------------
// Render the current view into <main>
// -------------------------------------
function renderView() {
  installMobileSelectEnhancement();

  if (!isOnboarded()) {
    currentView = "login";
  } else if (!isTourActive && !isCurrentPolicyAccepted() && currentView !== "consent") {
    currentView = "consent";
  }

  if (currentView !== "sync") window.DeviceSync?.stopScanner();

  if (isFloatingPopupWindow && !["consent", "login"].includes(currentView)) {
    document.body.classList.add("is-floating-popup-window");
    renderFloatingPopupContents();
    if (getActiveLockIn() && !lockInIntervalId) startLockInTicker();
    return;
  }
  document.body.classList.remove("is-floating-popup-window");

  if (isStickyNoteWindow && !["consent", "login"].includes(currentView)) {
    document.body.classList.add("is-sticky-note-window");
    const note = state.notes.find((item) => item.id === stickyNoteWindowId);
    document.title = `${note?.title || "Sticky Note"} — Questify`;
    mainEl.innerHTML = renderStickyNotePopup();
    attachStickyNotePopupHandlers();
    return;
  }
  document.body.classList.remove("is-sticky-note-window");

  if (isLockInTimerWindow && !["consent", "login"].includes(currentView)) {
    document.body.classList.add("is-lockin-timer-window");
    const active = getActiveLockIn();
    document.title = `${active?.title || "Lock In Timer"} — Questify`;
    mainEl.innerHTML = renderLockInTimerPopup();
    attachChallengesHandlers();
    if (active && !lockInIntervalId) startLockInTicker();
    return;
  }
  document.body.classList.remove("is-lockin-timer-window");

  if (isSessionNoteWindow && !["consent", "login"].includes(currentView)) {
    document.body.classList.add("is-session-note-window");
    const active = getActiveLockIn();
    document.title = `${active?.id === sessionNoteWindowId ? active.title : "Session Note"} — Questify`;
    mainEl.innerHTML = active?.id === sessionNoteWindowId
      ? `<section class="session-note-window">${renderLockInStickyNote()}</section>`
      : `<section class="session-note-window"><h1>Session note unavailable</h1><p class="text-muted">This Lock In session has ended.</p><button type="button" class="btn-secondary" data-session-note-window-close>Close window</button></section>`;
    attachChallengesHandlers();
    return;
  }
  document.body.classList.remove("is-session-note-window");

  if (isLockInFocusWindow && !["consent", "login"].includes(currentView)) {
    document.body.classList.add("is-lockin-focus-window");
    mainEl.innerHTML = `${renderLockInFocusWindow()}${renderLockInExitDialog()}`;
    attachLockInExitDialogHandlers();
    attachChallengesHandlers();
    if (getActiveLockIn() && !lockInIntervalId) startLockInTicker();
    return;
  }
  document.body.classList.remove("is-lockin-focus-window");

  const renderFn = views[currentView];

  if (!renderFn) {
    console.error(`No view registered for "${currentView}"`);
    mainEl.innerHTML = `<h2>Page not found</h2>`;
    return;
  }

  // Keep the generated QR DOM stable across status-driven sync view renders.
  const activePairingQr = currentView === "sync"
    ? mainEl.querySelector("#sync-qr-code.is-ready")
    : null;
  const manualPairingLinkOpen = currentView === "sync"
    && Boolean(mainEl.querySelector("#sync-manual-link")?.open);
  const activePairingQrContents = activePairingQr
    ? document.createDocumentFragment()
    : null;
  if (activePairingQrContents) {
    while (activePairingQr.firstChild) {
      activePairingQrContents.appendChild(activePairingQr.firstChild);
    }
  }

  mainEl.innerHTML = `${renderFn()}${renderLockInExitDialog()}${isTourActive ? renderTourOverlay() : ""}${renderAppFloatingWidgets()}`;

  const renderedPairingQr = currentView === "sync"
    ? mainEl.querySelector("#sync-qr-code.is-ready")
    : null;
  if (activePairingQrContents && renderedPairingQr) {
    renderedPairingQr.replaceChildren(activePairingQrContents);
  }
  if (manualPairingLinkOpen) {
    const renderedManualPairingLink = mainEl.querySelector("#sync-manual-link");
    if (renderedManualPairingLink) renderedManualPairingLink.open = true;
  }

  syncMobileSelectControls(mainEl);
  if (currentView === "habits") requestAnimationFrame(alignHabitWeekToToday);
  constrainAppFloatingWidgets();
  attachAppFloatingWidgetHandlers();
  updateActiveNavButton();
  toggleHeaderVisibility();
  attachLockInExitDialogHandlers();

  if (currentView === "login") {
    attachLoginFormHandler();
  }

  if (currentView === "consent") {
    attachConsentHandler();
  }

  if (currentView === "profile") {
    attachProfileHandlers();
  }

  if (currentView === "challenges") {
    attachChallengesHandlers();
  }

  if (currentView === "lockin") {
    attachChallengesHandlers();
  }

  if (currentView === "dashboard") {
    attachDashboardHandlers();
    attachHabitHandlers();
  }

  if (currentView === "settings") {
    attachSettingsHandlers();
  }

  if (currentView === "calendar") {
    attachCalendarHandlers();
    attachHabitHandlers();
  }

  if (currentView === "habits") {
    attachHabitHandlers();
  }

  if (currentView === "notes") {
    attachStickyNotesHandlers();
  }

  if (currentView === "sync") {
    window.DeviceSync?.attachHandlers();
  }

  if (getActiveLockIn() && !lockInIntervalId) startLockInTicker();

  if (isTourActive) {
    attachTourHandlers();
  }
}

function alignHabitWeekToToday() {
  if (!window.matchMedia("(max-width: 760px)").matches) return;
  const scroller = document.querySelector(".habit-week-scroll");
  const table = scroller?.querySelector(".habit-week-table");
  const todayHeader = table?.querySelector("thead th.is-today");
  const habitHeader = table?.querySelector("thead th:first-child");
  if (!scroller || !table || !todayHeader || !habitHeader || scroller.scrollWidth <= scroller.clientWidth) return;

  const visibleDateWidth = scroller.clientWidth - habitHeader.offsetWidth;
  const currentDayCenter = todayHeader.offsetLeft + todayHeader.offsetWidth / 2;
  const targetScrollLeft = currentDayCenter - habitHeader.offsetWidth - visibleDateWidth / 2;
  scroller.scrollLeft = Math.max(0, Math.min(targetScrollLeft, scroller.scrollWidth - scroller.clientWidth));
}

// -------------------------------------
// Highlight the nav button matching currentView
// -------------------------------------
function updateActiveNavButton() {
  document.querySelectorAll(".app-nav__btn[data-view]").forEach((btn) => {
    const isActive = btn.dataset.view === currentView;
    btn.classList.toggle("is-active", isActive);
    if (isActive) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }
  });
  const activeMoreView = ["challenges", "badges", "notes", "profile", "settings", "sync"].includes(currentView);
  const moreToggle = document.getElementById("nav-more-toggle");
  const nav = moreToggle?.closest(".app-nav");
  const secondaryNav = nav?.querySelector(".app-nav-secondary");
  secondaryNav?.classList.toggle(
    "is-expanded",
    activeMoreView || Boolean(nav?.classList.contains("is-more-open"))
  );
  if (moreToggle) {
    moreToggle.classList.toggle("is-active", activeMoreView);
    moreToggle.setAttribute("aria-current", activeMoreView ? "page" : "false");
  }
}

function applyNavigationLayout() {
  const isDesktop = !window.matchMedia("(max-width: 767.98px)").matches;
  const selectedMode = state.preferences.navigationMode || "auto";
  const effectiveMode = selectedMode === "auto"
    ? isDesktop ? "sidebar" : "bottom"
    : selectedMode === "sidebar" ? "sidebar" : "bottom";
  const isMobileSidebar = effectiveMode === "sidebar" && !isDesktop;
  if (!isMobileSidebar) {
    isMobileNavigationOpen = false;
  }
  document.body.classList.toggle("nav-layout-sidebar", effectiveMode === "sidebar");
  document.body.classList.toggle("nav-layout-bottom", effectiveMode === "bottom");
  document.body.classList.toggle("is-nav-collapsed", effectiveMode === "sidebar" && !isMobileSidebar && isSidebarCollapsed);
  document.body.classList.toggle("is-mobile-nav-open", isMobileSidebar && isMobileNavigationOpen);
  const button = document.getElementById("sidebar-collapse-btn");
  if (button) {
    if (isMobileSidebar) {
      button.setAttribute("aria-expanded", String(isMobileNavigationOpen));
      const label = isMobileNavigationOpen ? "Close navigation" : "Open navigation";
      button.setAttribute("aria-label", label);
      button.dataset.tooltip = label;
      button.removeAttribute("title");
      button.textContent = isMobileNavigationOpen ? "×" : "☰";
    } else {
      button.setAttribute("aria-expanded", String(!isSidebarCollapsed));
      const label = isSidebarCollapsed ? "Expand navigation" : "Collapse navigation";
      button.setAttribute("aria-label", label);
      button.dataset.tooltip = label;
      button.removeAttribute("title");
      button.textContent = isSidebarCollapsed ? "›" : "‹";
    }
  }
}

// -------------------------------------
// Navigate to a new view, update URL, re-render
// -------------------------------------
function navigateTo(viewName, pushToHistory = true) {
  const destination = viewName === "stats" ? "profile" : viewName;
  if (!views[destination]) {
    console.error(`Cannot navigate: "${viewName}" is not a valid view.`);
    return;
  }
  hideCustomTooltip();
  if (isTourActive && destination !== tourTargetView) {
    isTourActive = false;
    clearTourPositioning();
  }

  document.querySelector(".app-nav")?.classList.remove("is-more-open");
  document.getElementById("nav-more-toggle")?.setAttribute("aria-expanded", "false");
  isMobileNavigationOpen = false;
  applyNavigationLayout();
  currentView = destination;
  isEditingName = false;
  searchQuery = "";
  statusFilter = "all";
  dueFilter = "all";
  isConfirmingReset = false;
  isConfirmingLogout = false;
  dayDetailDate = null;
  if (destination === "calendar" || destination === "habits") {
    dayDetailDate = null;
    editingHabitId = null;
    confirmingHabitDeleteId = null;
  }

  if (pushToHistory) {
    history.pushState({ view: destination }, "", `${window.location.pathname}${window.location.search}`);
  }

  window.scrollTo(0, 0);
  renderView();
  document.documentElement.classList.remove("app-is-loading");
  hideCustomTooltip();
}

// -------------------------------------
// Delegate navigation clicks so destinations remain wired after DOM refreshes.
document.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest(".app-nav__btn[data-view]");
  if (button) navigateTo(button.dataset.view);
});

const sidebarCollapseButton = document.getElementById("sidebar-collapse-btn");
if (sidebarCollapseButton) {
  sidebarCollapseButton.addEventListener("click", () => {
    if (document.body.classList.contains("nav-layout-sidebar") &&
        window.matchMedia("(max-width: 767.98px)").matches) {
      isMobileNavigationOpen = !isMobileNavigationOpen;
      applyNavigationLayout();
      return;
    }
    isSidebarCollapsed = !isSidebarCollapsed;
    state.preferences.sidebarCollapsed = isSidebarCollapsed;
    saveState();
    applyNavigationLayout();
  });
}

const navMoreToggle = document.getElementById("nav-more-toggle");
if (navMoreToggle) {
  navMoreToggle.addEventListener("click", () => {
    const nav = navMoreToggle.closest(".app-nav");
    const isOpen = nav?.classList.toggle("is-more-open") || false;
    navMoreToggle.setAttribute("aria-expanded", String(isOpen));
    updateActiveNavButton();
  });
}

document.addEventListener("click", (event) => {
  const nav = document.querySelector(".app-nav");
  const target = event.target instanceof Element ? event.target : null;
  if (document.body.classList.contains("is-mobile-nav-open") && !target?.closest(".app-header")) {
    isMobileNavigationOpen = false;
    applyNavigationLayout();
  }
  if (!nav || nav.contains(target) || !nav.classList.contains("is-more-open")) return;
  nav.classList.remove("is-more-open");
  navMoreToggle?.setAttribute("aria-expanded", "false");
  updateActiveNavButton();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && document.body.classList.contains("is-mobile-nav-open")) {
    isMobileNavigationOpen = false;
    applyNavigationLayout();
    sidebarCollapseButton?.focus();
  }
});

window.addEventListener("resize", () => {
  applyNavigationLayout();
  requestAnimationFrame(alignHabitWeekToToday);
});

// -------------------------------------
// Handle browser back/forward buttons
// -------------------------------------
window.addEventListener("popstate", (event) => {
  const viewFromState = event.state?.view;
  if (viewFromState) {
    navigateTo(viewFromState, false);
  }
});

// -------------------------------------
// Initial load
// -------------------------------------
function init() {
  initPullToRefresh();
  initServiceWorkerUpdateNotifications();
  loadState();
  initCustomTooltips();
  isSidebarCollapsed = Boolean(state.preferences.sidebarCollapsed);
  applyNavigationLayout();
  applyTheme();

  if (!isOnboarded()) {
    navigateTo("login", true);
    console.log("Questify app initialized. User not onboarded - showing login.");
    return;
  }

  if (!state.user.hasSeenTour && !state.user.hasCompletedTour) {
    startProductTour();
    return;
  }

  if (!isCurrentPolicyAccepted()) {
    navigateTo("consent", false);
    console.log("Questify requires local acceptance of the current policy version.");
    return;
  }

  ensureMonthlySummaryArchive();
  startMonthlySummaryChecks();
  initializeDeviceSync();
  loadAnalyticsAfterConsent();
  checkBadges();

  if (isLockInFocusWindow) window.scrollTo(0, 0);
  if (!isLockInFocusWindow && !isFloatingPopupWindow) {
    initNotifBell();
    checkDailyReminder();
  }

  const hashView = window.location.hash.replace("#", "");
  const startingView = window.DeviceSync?.shouldOpenSyncPage()
    ? "sync"
    : getActiveLockIn()?.wasInterrupted
    ? "lockin"
    : isStickyNoteWindow
    ? "notes"
    : (hashView === "stats" ? "profile" : views[hashView] && hashView !== "tour" ? hashView : "dashboard");
  if (hashView) {
    history.replaceState({ view: startingView }, "", `${window.location.pathname}${window.location.search}`);
  }
  navigateTo(startingView, false);
  console.log("Questify app initialized.");
}

// -------------------------------------
// Global error boundary: catch unexpected startup failures
// -------------------------------------
function renderErrorBoundary(error) {
  console.error("Fatal error during app initialization:", error);
  appRoot.innerHTML = `
    <div class="error-boundary">
      <div class="error-boundary__card">
        <div class="error-boundary__icon">${renderAppIcon("alert")}</div>
        <h2>Something went wrong</h2>
        <p class="text-muted">
          Questify couldn't start properly. This is usually caused by corrupted local data.
        </p>
        <button id="error-reset-btn" class="btn">Reset & Reload</button>
      </div>
    </div>
  `;

  const resetBtn = document.getElementById("error-reset-btn");
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      localStorage.removeItem(STORAGE_KEY);
      window.location.reload();
    });
  }
  document.documentElement.classList.remove("app-is-loading");
}

try {
  init();
} catch (error) {
  renderErrorBoundary(error);
}