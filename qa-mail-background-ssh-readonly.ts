// Live READ-ONLY probe, never part of the offline suites or the app startup.
// Uses existing SSH authentication to query only this service's sanitized state.
import { Script } from 'scripting'
import { queryN1BackgroundStatus } from './mail-background-runtime'
queryN1BackgroundStatus().then(value => Script.exit({ suite: 'n1-background-ssh-readonly', ...value, mailCredentialReads: 0, notificationsSent: 0, serviceWrites: 0 })).catch(() => Script.exit({ suite: 'n1-background-ssh-readonly', failed: true, error: 'Pinned native SSH status query did not complete; no deployment was attempted.' }))
