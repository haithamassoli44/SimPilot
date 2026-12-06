'use strict';
/**
 * Feature catalog: what an app/test needs -> which simslim services must stay enabled.
 *
 * keep.categories : whole simslim categories to leave enabled (used when the daemon set is uncertain)
 * keep.labels     : individual launchd labels to leave enabled (used when the daemon is known exactly)
 * doctor          : `simslim doctor` feature ids that must pass before a lease is granted
 * groups          : task groups this feature belongs to (task profiles = project features ∩ task groups)
 * detect          : evidence rules. in = dep|code|plist|ent|expo|test, conf = high|medium
 *
 * Features with empty keep (camera, location, local notifications, ...) are served by core daemons
 * simslim never disables; they are still recorded so the analysis explains itself.
 */

const F = {
  'push': {
    desc: 'Remote push notifications (APNs)', groups: ['notifications'],
    keep: { labels: ['com.apple.apsd'] }, doctor: ['push'],
    detect: [
      { in: 'ent', re: /aps-environment/, conf: 'high' },
      { in: 'plist', re: /remote-notification/, conf: 'high' },
      { in: 'code', re: /registerForRemoteNotifications|didRegisterForRemoteNotificationsWithDeviceToken|getExpoPushTokenAsync|getDevicePushTokenAsync|messaging\(\)\.getToken|OneSignal/, conf: 'high' },
      { in: 'dep', re: /^(@react-native-firebase\/messaging|react-native-onesignal|onesignal-expo-plugin|react-native-push-notification|@notifee\/react-native)$/, conf: 'high' },
      { in: 'test', re: /simctl\s+push|xcrun simctl push|\.apns\b/, conf: 'high' },
    ],
  },
  'local-notifications': {
    desc: 'Local notifications (usernotificationsd, core)', groups: ['notifications'], keep: {}, doctor: [],
    detect: [
      { in: 'code', re: /UNUserNotificationCenter|UserNotifications|scheduleNotificationAsync|presentNotificationAsync/, conf: 'high' },
      { in: 'dep', re: /^expo-notifications$/, conf: 'medium' },
    ],
  },
  'storekit': {
    desc: 'StoreKit / in-app purchases', groups: ['commerce'],
    keep: { categories: ['store'] }, doctor: ['storekit', 'app-store'],
    detect: [
      { in: 'code', re: /\bimport StoreKit\b|Product\.products\(|SKPaymentQueue|AppStore\.sync|Transaction\.updates/, conf: 'high' },
      { in: 'dep', re: /^(react-native-iap|expo-in-app-purchases|react-native-purchases|expo-iap)$/, conf: 'high' },
      { in: 'file', re: /\.storekit$/, conf: 'high' },
    ],
  },
  'wallet': {
    desc: 'Wallet / Apple Pay', groups: ['commerce'],
    keep: { categories: ['store', 'other'] }, doctor: ['wallet'],
    detect: [
      { in: 'code', re: /\bimport PassKit\b|PKPaymentAuthorization|PKAddPassesViewController|ApplePayButton/, conf: 'high' },
      { in: 'ent', re: /in-app-payments|pass-type-identifiers/, conf: 'high' },
      { in: 'dep', re: /^(@stripe\/stripe-react-native|expo-apple-pay|react-native-payments)$/, conf: 'medium' },
    ],
  },
  'universal-links': {
    desc: 'Universal links / associated domains (swcd)', groups: ['notifications', 'web'],
    keep: { labels: ['com.apple.swcd'] }, doctor: ['universal-links'],
    detect: [
      { in: 'ent', re: /associated-domains/, conf: 'high' },
      { in: 'expo', re: /associatedDomains|applinks:/, conf: 'high' },
      { in: 'test', re: /openLink:\s*https?:|simctl\s+openurl\s+\S+\s+https?:/, conf: 'medium' },
    ],
  },
  'web-content': {
    desc: 'In-app browser / OAuth web session / WebKit content (Safari services)', groups: ['web'],
    keep: { categories: ['web'] }, doctor: [],
    detect: [
      { in: 'code', re: /SFSafariViewController|ASWebAuthenticationSession|WKWebView|openAuthSessionAsync|openBrowserAsync/, conf: 'high' },
      { in: 'dep', re: /^(expo-web-browser|expo-auth-session|react-native-webview|react-native-inappbrowser-reborn|@auth\/core)$/, conf: 'medium' },
    ],
  },
  'photos': {
    desc: 'Photo picker / Photos library', groups: ['media'],
    keep: { categories: ['photos'] }, doctor: ['photos'],
    detect: [
      { in: 'code', re: /PhotosPicker|PHPicker|PHPhotoLibrary|PHAsset|UIImagePickerController|launchImageLibraryAsync|MediaLibrary\./, conf: 'high' },
      { in: 'plist', re: /NSPhotoLibrary(Add)?UsageDescription/, conf: 'high' },
      { in: 'dep', re: /^(expo-image-picker|expo-media-library|react-native-image-picker|react-native-image-crop-picker|@react-native-camera-roll\/camera-roll)$/, conf: 'high' },
      { in: 'test', re: /addMedia|simctl\s+addmedia/, conf: 'high' },
    ],
  },
  'files-picker': {
    desc: 'Document picker / Files Recents (searchd)', groups: ['media'],
    keep: { labels: ['com.apple.searchd'] }, doctor: ['files-recents'],
    detect: [
      { in: 'code', re: /UIDocumentPicker|\.fileImporter\(|fileImporter|DocumentPicker\.getDocumentAsync|UIDocumentBrowserViewController/, conf: 'high' },
      { in: 'dep', re: /^(expo-document-picker|react-native-document-picker|@react-native-documents\/picker)$/, conf: 'high' },
    ],
  },
  'spotlight': {
    desc: 'CoreSpotlight indexing / Spotlight search', groups: ['ai-ml'],
    keep: { categories: ['search'] }, doctor: ['spotlight'],
    detect: [{ in: 'code', re: /CoreSpotlight|CSSearchableItem|isEligibleForSearch|IndexedEntity/, conf: 'high' }],
  },
  'music-library': {
    desc: 'Music library / MusicKit', groups: ['media'],
    keep: { categories: ['store', 'photos'] }, doctor: [],
    detect: [{ in: 'code', re: /MPMediaLibrary|MPMediaQuery|\bimport MusicKit\b|MusicAuthorization/, conf: 'high' }],
  },
  'contacts': {
    desc: 'Contacts / contact picker', groups: ['pim'],
    keep: { categories: ['pim'] }, doctor: ['contacts'],
    detect: [
      { in: 'code', re: /\bimport Contacts(UI)?\b|CNContactStore|CNContactPicker/, conf: 'high' },
      { in: 'plist', re: /NSContactsUsageDescription/, conf: 'high' },
      { in: 'dep', re: /^(expo-contacts|react-native-contacts)$/, conf: 'high' },
    ],
  },
  'calendar': {
    desc: 'Calendar / Reminders (EventKit)', groups: ['pim'],
    keep: { categories: ['pim'] }, doctor: ['calendar', 'reminders'],
    detect: [
      { in: 'code', re: /\bimport EventKit(UI)?\b|EKEventStore|EKEventEditViewController/, conf: 'high' },
      { in: 'plist', re: /NSCalendars(FullAccess|WriteOnly)?UsageDescription|NSRemindersUsageDescription/, conf: 'high' },
      // react-native-calendars is a pure-JS UI component and deliberately NOT matched
      { in: 'dep', re: /^(expo-calendar|react-native-calendar-events|react-native-add-calendar-event)$/, conf: 'high' },
    ],
  },
  'mail-compose': {
    desc: 'Mail / Messages compose sheets', groups: ['pim'],
    keep: { categories: ['pim'] }, doctor: ['mail'],
    detect: [
      { in: 'code', re: /MFMailComposeViewController|MFMessageComposeViewController/, conf: 'high' },
      { in: 'dep', re: /^(expo-mail-composer|expo-sms)$/, conf: 'high' },
    ],
  },
  'widgets': {
    desc: 'Home/Lock Screen widgets (WidgetKit)', groups: ['widgets'],
    keep: { categories: ['widgets'] }, doctor: ['widgets'],
    detect: [
      { in: 'code', re: /\bimport WidgetKit\b|WidgetCenter\.shared|TimelineProvider/, conf: 'high' },
      { in: 'plist', re: /com\.apple\.widgetkit-extension/, conf: 'high' },
      { in: 'dep', re: /^(@bacons\/apple-targets|react-native-widget-extension|expo-widgets)$/, conf: 'high' },
    ],
  },
  'live-activities': {
    desc: 'Live Activities / Dynamic Island (ActivityKit)', groups: ['widgets', 'notifications'],
    keep: { categories: ['widgets'] }, doctor: ['widgets'],
    detect: [
      { in: 'code', re: /\bimport ActivityKit\b|Activity<|ActivityAttributes/, conf: 'high' },
      { in: 'plist', re: /NSSupportsLiveActivities/, conf: 'high' },
      { in: 'dep', re: /^(expo-live-activity|react-native-live-activity)$/, conf: 'high' },
    ],
  },
  'app-intents': {
    desc: 'App Intents / App Shortcuts (linkd)', groups: ['ai-ml', 'widgets'],
    keep: { labels: ['com.apple.linkd'] }, doctor: [],
    detect: [{ in: 'code', re: /\bimport AppIntents\b|AppShortcutsProvider|: AppIntent\b|AppEntity/, conf: 'high' }],
  },
  'speech': {
    desc: 'Speech recognition / dictation / TTS (Siri & speech services)', groups: ['ai-ml', 'media'],
    keep: { categories: ['siri'] }, doctor: ['siri'],
    detect: [
      { in: 'code', re: /SFSpeechRecognizer|\bimport Speech\b|SpeechAnalyzer|SpeechTranscriber|AVSpeechSynthesizer/, conf: 'high' },
      { in: 'plist', re: /NSSpeechRecognitionUsageDescription/, conf: 'high' },
      { in: 'dep', re: /^(expo-speech|expo-speech-recognition|@react-native-voice\/voice|@jamsch\/expo-speech-recognition)$/, conf: 'high' },
    ],
  },
  'siri-intents': {
    desc: 'SiriKit intents / voice shortcuts', groups: ['ai-ml'],
    keep: { categories: ['siri'] }, doctor: ['siri'],
    detect: [
      { in: 'ent', re: /com\.apple\.developer\.siri/, conf: 'high' },
      { in: 'code', re: /INInteraction|INVoiceShortcut|INPreferences\.requestSiriAuthorization/, conf: 'high' },
    ],
  },
  'apple-intelligence': {
    desc: 'Foundation Models / Apple Intelligence (model + asset services)', groups: ['ai-ml'],
    keep: { categories: ['siri', 'other'] }, doctor: ['siri'],
    detect: [
      { in: 'code', re: /\bimport FoundationModels\b|LanguageModelSession|SystemLanguageModel|ImagePlayground|WritingTools/, conf: 'high' },
    ],
  },
  'natural-language': {
    desc: 'NaturalLanguage framework (naturallanguaged)', groups: ['ai-ml'],
    keep: { labels: ['com.apple.naturallanguaged'] }, doctor: [],
    detect: [{ in: 'code', re: /\bimport NaturalLanguage\b|NLTagger|NLEmbedding|NLModel/, conf: 'high' }],
  },
  'translation': {
    desc: 'Translation framework (language assets via mobileassetd)', groups: ['ai-ml'],
    keep: { labels: ['com.apple.mobileassetd'] }, doctor: [],
    detect: [{ in: 'code', re: /\bimport Translation\b|TranslationSession|\.translationTask\(/, conf: 'high' }],
  },
  'coreml-vision': {
    desc: 'CoreML / Vision (in-process; OS model assets via mobileassetd)', groups: ['ai-ml'],
    keep: { labels: ['com.apple.mobileassetd'] }, doctor: [],
    detect: [{ in: 'code', re: /\bimport (CoreML|Vision|VisionKit|CreateML)\b|VNRecognizeTextRequest|MLModel\b|DataScannerViewController/, conf: 'medium' }],
  },
  'icloud': {
    desc: 'iCloud / CloudKit / Sign in with Apple / Apple Account', groups: ['identity'],
    keep: { categories: ['icloud'] }, doctor: ['icloud', 'keychain-sync'],
    detect: [
      { in: 'ent', re: /com\.apple\.developer\.(icloud|ubiquity|applesignin)/, conf: 'high' },
      { in: 'code', re: /\bimport CloudKit\b|CKContainer|NSUbiquitousKeyValueStore|ASAuthorizationAppleIDProvider|SignInWithAppleButton/, conf: 'high' },
      { in: 'dep', re: /^(expo-apple-authentication|@invertase\/react-native-apple-authentication|react-native-cloud-store)$/, conf: 'high' },
    ],
  },
  'health': {
    desc: 'HealthKit / HomeKit / Fitness', groups: ['health'],
    keep: { categories: ['health'] }, doctor: ['health', 'homekit'],
    detect: [
      { in: 'ent', re: /healthkit|homekit/i, conf: 'high' },
      { in: 'code', re: /\bimport (HealthKit|HomeKit)\b|HKHealthStore|HMHomeManager/, conf: 'high' },
      { in: 'dep', re: /^(react-native-health|@kingstinct\/react-native-healthkit|expo-health)$/, conf: 'high' },
    ],
  },
  'maps': {
    desc: 'MapKit / Maps / Weather background services', groups: ['location'],
    keep: { categories: ['apps'] }, doctor: ['maps'],
    detect: [
      { in: 'code', re: /\bimport (MapKit|WeatherKit)\b|MKMapView|MKMapSnapshotter|MKLocalSearch|WeatherService\.shared/, conf: 'high' },
      { in: 'dep', re: /^(react-native-maps|expo-maps|@rnmapbox\/maps)$/, conf: 'high' },
    ],
  },
  'messaging': {
    desc: 'iMessage / FaceTime / CallKit identity services', groups: ['comms'],
    keep: { categories: ['messaging'] }, doctor: ['imessage'],
    detect: [{ in: 'code', re: /\bimport (CallKit|Messages|IdentityLookup)\b|CXProvider|MSMessagesAppViewController/, conf: 'high' }],
  },
  'device-connectivity': {
    desc: 'Watch / Multipeer / Nearby / CarPlay / Find My', groups: ['comms'],
    keep: { categories: ['connectivity'] }, doctor: ['find-my'],
    detect: [{ in: 'code', re: /\bimport (WatchConnectivity|MultipeerConnectivity|NearbyInteraction|CarPlay)\b|WCSession/, conf: 'high' }],
  },
  'screen-time': {
    desc: 'Family Controls / Screen Time', groups: ['identity'],
    keep: { categories: ['family'] }, doctor: ['screen-time'],
    detect: [
      { in: 'ent', re: /family-controls/, conf: 'high' },
      { in: 'code', re: /\bimport (FamilyControls|ManagedSettings|DeviceActivity)\b/, conf: 'high' },
    ],
  },
  'device-check': {
    desc: 'DeviceCheck / App Attest', groups: ['identity'],
    keep: { labels: ['com.apple.devicecheckd'] }, doctor: [],
    detect: [
      { in: 'code', re: /\bimport DeviceCheck\b|DCAppAttestService|DCDevice/, conf: 'high' },
      { in: 'dep', re: /^(@react-native-firebase\/app-check|react-native-device-check|expo-app-integrity)$/, conf: 'high' },
    ],
  },
  'app-clips': {
    desc: 'App Clips', groups: ['commerce'],
    keep: { categories: ['other'] }, doctor: ['app-clips'],
    detect: [{ in: 'ent', re: /parent-application-identifiers|on-demand-install-capable/, conf: 'high' }],
  },
  'mdm': {
    desc: 'Managed app configuration / declarative device management', groups: ['identity'],
    keep: { categories: ['mdm'] }, doctor: ['mdm'],
    detect: [{ in: 'code', re: /com\.apple\.configuration\.managed|ManagedAppConfig/, conf: 'medium' }],
  },
  // --- core-served features: recorded for the report, no simslim keeps needed ---
  'camera-mic': { desc: 'Camera / microphone / AVFoundation playback (core)', groups: ['media'], keep: {}, doctor: [],
    detect: [{ in: 'plist', re: /NSCameraUsageDescription|NSMicrophoneUsageDescription/, conf: 'high' }, { in: 'code', re: /AVCaptureSession|AVAudioRecorder|AVPlayer|AVAudioSession/, conf: 'high' }] },
  'location': { desc: 'Core Location (core)', groups: ['location'], keep: {}, doctor: [],
    detect: [{ in: 'code', re: /CLLocationManager|getCurrentPositionAsync|requestForegroundPermissionsAsync/, conf: 'high' }, { in: 'dep', re: /^(expo-location|react-native-geolocation-service|@react-native-community\/geolocation)$/, conf: 'high' }] },
  'biometrics-keychain': { desc: 'Face ID / local Keychain (core)', groups: ['identity'], keep: {}, doctor: [],
    detect: [{ in: 'code', re: /LAContext|SecItemAdd|authenticateAsync/, conf: 'high' }, { in: 'dep', re: /^(expo-secure-store|expo-local-authentication|react-native-keychain)$/, conf: 'high' }] },
  'background-tasks': { desc: 'BGTaskScheduler / background fetch (core)', groups: [], keep: {}, doctor: [],
    detect: [{ in: 'code', re: /BGTaskScheduler|BackgroundFetch\.registerTaskAsync/, conf: 'high' }] },
  'xcuitest': { desc: 'XCUITest / agent-device runner (gamed is always on)', groups: [], keep: {}, doctor: [],
    detect: [{ in: 'code', re: /XCUIApplication\(/, conf: 'high' }] },
};

const NEUTRAL = [
  // Expo SDK modules that only use core services
  'expo', 'expo-modules-core', 'expo-router', 'expo-constants', 'expo-linking', 'expo-font', 'expo-asset', 'expo-file-system',
  'expo-image', 'expo-haptics', 'expo-status-bar', 'expo-system-ui', 'expo-splash-screen', 'expo-blur', 'expo-linear-gradient',
  'expo-clipboard', 'expo-crypto', 'expo-device', 'expo-application', 'expo-localization', 'expo-updates', 'expo-dev-client',
  'expo-dev-launcher', 'expo-dev-menu', 'expo-keep-awake', 'expo-sharing', 'expo-symbols', 'expo-glass-effect',
  'expo-navigation-bar', 'expo-sqlite', 'expo-av', 'expo-video', 'expo-audio', 'expo-store-review', 'expo-task-manager',
  'expo-background-fetch', 'expo-network', 'expo-screen-orientation', 'expo-brightness', 'expo-print', 'expo-image-manipulator',
  'expo-camera', 'expo-barcode-scanner', 'expo-sensors', 'expo-battery', 'expo-cellular', 'expo-insights', 'expo-manifests',
  'expo-json-utils', 'expo-structured-headers', 'expo-eas-client', 'expo-mesh-gradient', 'expo-web-browser', '@expo/*',
  '@expo-google-fonts/*',
  // React Native core + common UI/infra libraries (no managed system daemons)
  'react-native', 'react-native-web', 'react-native-reanimated', 'react-native-gesture-handler', 'react-native-screens',
  'react-native-safe-area-context', 'react-native-svg', 'react-native-mmkv', 'react-native-worklets', 'react-native-worklets-core',
  '@react-native-async-storage/async-storage', 'react-native-pager-view', 'react-native-webview', '@shopify/flash-list',
  'react-native-keyboard-controller', 'lottie-react-native', '@gorhom/bottom-sheet', 'react-native-vector-icons',
  '@react-native-vector-icons/*', '@react-native-community/netinfo', '@react-native-community/slider',
  '@react-native-community/datetimepicker', '@react-native-picker/picker', 'react-native-view-shot', 'react-native-nitro-modules',
  'react-native-edge-to-edge', '@sentry/react-native', 'react-native-device-info', 'react-native-haptic-feedback',
  '@react-native-masked-view/masked-view', 'react-native-enriched-markdown', 'react-native-enriched',
  'react-native-calendars', 'react-native-modal', 'react-native-url-polyfill', 'react-native-flash-message',
  'react-native-get-random-values', 'react-native-restart', 'react-native-confirmation-code-field', 'react-native-error-boundary',
  'react-native-reanimated-carousel', 'react-native-star-rating-widget',
];
/** Native modules known to need no simslim-managed service. Supports "@scope/*". */
function isNeutral(name) {
  return NEUTRAL.some(p => p.endsWith('/*') ? name.startsWith(p.slice(0, -1)) : p === name);
}

module.exports = { FEATURES: F, NEUTRAL, isNeutral };
