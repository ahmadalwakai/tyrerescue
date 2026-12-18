#!/usr/bin/env python3
import hashlib
import io
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import wave
import zipfile

release_lock = json.loads((Path(__file__).resolve().parent / 'release-lock.json').read_text())
assert release_lock['version'] == '1.0.38' and release_lock['buildNumber'] == '82', 'Wrong finalized release'
assert release_lock['bundleIdentifier'] == 'uk.tyrerescue.assistedchat' and release_lock['teamId'] == 'BXK52CMHR2', 'Wrong finalized app identity'
temp = Path(os.environ['ASSISTED_CI_TEMP'])
work = temp / 'assisted-ios82-work'
output = temp / 'assisted-ios82-output'
ipas = list((work / 'export').glob('*.ipa'))
assert len(ipas) == 1, 'Expected exactly one IPA'
inspection = work / 'ipa-inspection'
inspection.mkdir()
with zipfile.ZipFile(ipas[0]) as archive:
    for entry in archive.infolist():
        target = (inspection / entry.filename).resolve()
        assert target.is_relative_to(inspection.resolve()), 'Unexpected IPA path'
# ditto preserves executable modes and framework metadata needed by codesign.
subprocess.run(['ditto', '-x', '-k', str(ipas[0]), str(inspection)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
apps = list((inspection / 'Payload').glob('*.app'))
assert len(apps) == 1, 'Expected exactly one application'
app = apps[0]
info = plistlib.loads((app / 'Info.plist').read_bytes())
assert info['CFBundleIdentifier'] == 'uk.tyrerescue.assistedchat', 'Wrong exported application'
assert info['CFBundleShortVersionString'] == '1.0.38' and info['CFBundleVersion'] == '82', 'Wrong exported version'
assert info.get('ITSAppUsesNonExemptEncryption') is False, 'Missing encryption export declaration'
for permission in ['NSCameraUsageDescription', 'NSMicrophoneUsageDescription', 'NSPhotoLibraryUsageDescription', 'NSFaceIDUsageDescription']:
    assert info.get(permission), 'Missing required permission description'
assert not list(app.glob('PlugIns/*.appex')), 'Unexpected extension signing scope'
subprocess.run(['codesign', '--verify', '--deep', '--strict', str(app)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
ent = subprocess.check_output(['codesign', '-d', '--entitlements', ':-', str(app)], stderr=subprocess.DEVNULL)
entitlements = plistlib.loads(ent)
assert entitlements.get('application-identifier') == 'BXK52CMHR2.uk.tyrerescue.assistedchat', 'Wrong signed app identifier'
assert entitlements.get('com.apple.developer.team-identifier') == 'BXK52CMHR2', 'Wrong signed team'
assert entitlements.get('aps-environment') == 'production', 'Production push entitlement is missing'
assert not entitlements.get('get-task-allow'), 'Debug signing is prohibited'
profile = plistlib.loads(subprocess.check_output(['security', 'cms', '-D', '-i', str(app / 'embedded.mobileprovision')], stderr=subprocess.DEVNULL))
assert profile['Entitlements']['application-identifier'] == 'BXK52CMHR2.uk.tyrerescue.assistedchat', 'Wrong embedded profile'
assert not profile.get('ProvisionedDevices') and not profile.get('ProvisionsAllDevices'), 'Not App Store distribution'
architecture = subprocess.check_output(['lipo', '-archs', str(app / info['CFBundleExecutable'])], text=True).strip()
assert architecture == 'arm64', 'Unexpected device architecture'
native_binary = (app / info['CFBundleExecutable']).read_bytes()
assert b'ExpoSecureStore' in native_binary, 'SecureStore native module is missing from the shipped executable'
background_modes = info.get('UIBackgroundModes', [])
assert 'voip' in background_modes and 'audio' in background_modes, 'Phone line background modes are missing'
assert b'TrPhoneModule' in native_binary, 'Phone line native module is missing from the shipped executable'
framework_names = [p.name for p in (app / 'Frameworks').glob('*.framework')] if (app / 'Frameworks').is_dir() else []
assert any(name.startswith('VonageClientSDK') for name in framework_names) or b'VGVoiceClient' in native_binary, 'Vonage voice library is missing'
assert any(name.startswith('RNSVG') for name in framework_names) or b'RNSVG' in native_binary, 'Phone wheel drawing library is missing'
assert (app / 'main.jsbundle').is_file() and (app / 'main.jsbundle').stat().st_size > 100000, 'Release JavaScript bundle is missing'
bundle = (app / 'main.jsbundle').read_bytes()
bundle_text = bundle.decode('utf8', errors='ignore') + '\n' + bundle.decode('utf-16-le', errors='ignore')
required_ui_markers = ['https://www.tyrerescue.uk', 'assisted-chat-header-live-visitors-change', 'Visitor count changed.', 'assisted-chat-header-chat-hub-button', 'assisted-chat-header-profile-button', 'Opening conversation...', 'My account and settings', 'Copy coordinates', 'Coordinates copied.']
required_ui_markers += ['assisted-chat-header-incoming-call', 'Returning customer', 'No previous bookings',
                        'History unavailable', 'Incoming caller history', 'Retry history check',
                        'Previous booking price', 'Not recorded', '/api/mobile/admin/phone/incoming-call',
                        '/api/mobile/admin/customers/match?phone=', 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY']
required_ui_markers += ['bonline-call-button', 'bonline-call-card', 'assisted-chat-header-caller-history', '/api/mobile/admin/phone/analytics', '/api/mobile/admin/phone/outbound']
required_ui_markers += ['When does the customer need us?', 'Registered customers', 'First-time App Store downloads']
required_ui_markers += ['quick-entry-card', 'Get price & ETA', 'Use postcode centre (approx.)', 'Type at least a size and a postcode.']
required_ui_markers += ['All workspaces', 'Create payment link', 'Suspend account', 'x-workspace-source-app']
required_ui_markers += ['Operator responsibility', 'Retry saved message', '/api/mobile/admin/booking-operations/']
# Release 70: the customer's tyre size from the location link fills the draft.
required_ui_markers += ['Customer tyre size differs', 'The customer could not find the tyre size. Call them to check.']
# Release 71: one notice per phone call, and the caller offer on every booking step.
required_ui_markers += ['New booking for this caller', 'Use caller number in this booking']
# Release 72: staff confirm the customer's price (pop-up), and Complete Job asks how an unpaid job was paid.
required_ui_markers += ['/api/mobile/admin/price-confirmations', 'Total the customer pays', 'Not on their page: Done texts them the price and link.', 'Paid in cash on site (asked at Complete Job)']
# Release 73: a customer's discount request, with the budget and three prices to pick from.
required_ui_markers += ['Discount request', "No discount now, we'll call them", "A discount can't be more than their price now, "]
# Release 74: WhatsApp recommended for a caller, waiting callers, and booking codes on screens.
required_ui_markers += ['Opens WhatsApp to this number, ready to send.', '1 more caller is waiting for a booking.', 'waiting-callers', 'location-booking-code', 'price-confirm-booking', 'Kept the booking on screen. Clear it first to load this call.']
# Release 75: today's takings in red, the Today bookings tab, today's calls, and the number-first link sheet.
required_ui_markers += ["Today's calls", '/api/mobile/admin/payments/today', '/api/mobile/admin/phone/daily-callers?date=', 'assisted-chat-header-today-takings', 'location-send-phone', 'No bookings made or due today yet', 'No name given']
# Release 76: Today's calls sits under the red takings figure in the header.
required_ui_markers += ['assisted-chat-header-todays-calls']
# Release 77: tapping a caller in Today's calls opens their booking.
required_ui_markers += ['daily-caller-row', 'daily-caller-booking', "Couldn't look up this number's bookings"]
# Release 78: the phone line rings the iPhone like a real call.
required_ui_markers += ['/api/mobile/admin/phone/line/device', '/api/mobile/admin/phone/line/status', '/api/mobile/admin/phone/line/test-ring', 'Missed, left a voicemail']
# Release 79: the phone line as a wheel, with the call's own buttons under it.
required_ui_markers += ['assisted-chat-phone-wheel', 'assisted-chat-phone-line-answer', 'assisted-chat-phone-line-keypad', 'Call a number from our line', 'Emergency mobile fitting']
# Release 80: voicemail plays in the call list.
required_ui_markers += ['phone-line-voicemail', '/voicemail', 'Could not play this voice message. Check the connection and try again.']
# Release 81: a call's recording plays in the call list.
required_ui_markers += ['phone-line-recording', '/recording', 'Call recording', 'call recording']
# Release 82: the WhatsApp inbox for our line, opened from More, Phone line and its push.
required_ui_markers += ['/api/mobile/admin/phone/whatsapp', 'whatsapp_message', 'whatsapp-thread', 'whatsapp-send', 'phone-line-whatsapp', 'No WhatsApp messages yet. Customers can write to ']
assert all(marker in bundle_text for marker in required_ui_markers), 'Expected production API or fixed UI markers are missing'
assert bundle[:8] == bytes.fromhex('c61fbc03c103191f'), 'Expected production Hermes bytecode'
import re
assert not re.search(r'\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b|\bwhsec_[A-Za-z0-9]{16,}|-----BEGIN (?:[A-Z ]+)?PRIVATE KEY-----|\bsk\.[A-Za-z0-9_-]{20,}\.', bundle_text), 'Private literal in shipped JavaScript'
public_mapbox_token = os.environ.get('EXPO_PUBLIC_MAPBOX_TOKEN', '')
assert public_mapbox_token.startswith('pk.') and public_mapbox_token in bundle_text, 'Expected configured public map token missing'
assert 'Choose a driver to start chatting' not in bundle_text, 'Duplicate chat launch card remains in shipped JavaScript'
for tone in ['urgent_booking.mp3', 'chat-send.wav', 'chat-receive.wav', 'price_confirm.wav']:
    assert any(p.name == tone for p in app.rglob(tone)), 'A required notification/chat sound is missing'
# Release 72: the price confirmation sound the owner chose (sound 3, Mixkit 861).
assert hashlib.sha256(next(app.rglob('price_confirm.wav')).read_bytes()).hexdigest() == '674c0078799647af479635147d14df0f9b1b17fc2e47b2386481afd0df633e0a', 'Price confirmation sound differs from the one chosen'
notification_sound = app / 'assisted_notification.wav'
assert notification_sound.is_file(), 'External notification sound is missing from the main app bundle'
notification_sound_bytes = notification_sound.read_bytes()
notification_sound_sha256 = hashlib.sha256(notification_sound_bytes).hexdigest()
assert notification_sound_sha256 == '0479a7f42bbb815ba38f824c9b619fd70ace09ea381aa4c80ea692b723628ea2', 'External notification sound differs from selected source'
with wave.open(io.BytesIO(notification_sound_bytes), 'rb') as sound:
    assert sound.getcomptype() == 'NONE' and sound.getnchannels() == 1 and sound.getsampwidth() == 2, 'External notification sound must be mono PCM16'
    assert sound.getframerate() == 44100 and sound.getnframes() == 308700, 'External notification sound must be exactly seven seconds at 44100 Hz'
location_sound = app / 'location_shared.wav'
assert location_sound.is_file(), 'Location shared sound is missing from the main app bundle'
location_sound_bytes = location_sound.read_bytes()
location_sound_sha256 = hashlib.sha256(location_sound_bytes).hexdigest()
assert location_sound_sha256 == release_lock['locationSharedSoundSha256'] == 'e3c4e12d50939a90f88f6418fd8df03ae5b7a9d864c77be9864f9b5d2782335d', 'Location shared sound differs from the chosen source'
with wave.open(io.BytesIO(location_sound_bytes), 'rb') as sound:
    assert sound.getcomptype() == 'NONE' and sound.getnchannels() == 1 and sound.getsampwidth() == 2 and sound.getframerate() == 44100, 'Location shared sound must be mono PCM16 at 44100 Hz'
    assert 0 < sound.getnframes() < 30 * 44100, 'Location shared sound must be shorter than the 30 second iOS limit'
assert not list(app.rglob('*.p12')) and not list(app.rglob('*.p8')) and not list(app.rglob('.env*')), 'Private source material in IPA'
destination = output / 'assisted-chat-1.0.38-82.ipa'
shutil.copyfile(ipas[0], destination)
manifest = {'version': '1.0.38', 'buildNumber': '82', 'bundleIdentifier': 'uk.tyrerescue.assistedchat', 'teamId': 'BXK52CMHR2', 'sourceManifestSha256': release_lock['sourceManifestSha256'], 'ipaSha256': hashlib.sha256(destination.read_bytes()).hexdigest(), 'ipaBytes': destination.stat().st_size, 'architecture': architecture, 'hermesBundleSha256': hashlib.sha256(bundle).hexdigest(), 'uiMarkersVerified': required_ui_markers, 'duplicateChatLaunchCardAbsent': True, 'configuredPublicMapboxTokenPresent': True, 'privateBundleLiteralsAbsent': True, 'productionAPNs': True, 'nativeSecureStoreVerified': True, 'incomingCallerHistoryAndPriceVerified': True, 'nodeVersion': '24.22.1', 'signatureVerified': True, 'appStoreDistributionProfile': True, 'xcodeVersion': '26.2', 'xcodeBuild': '17C52', 'iOSSdk': '26.2', 'runner': 'mac_mini_m2', 'repository': 'ahmadalwakai/tyrerescue', 'commit': subprocess.check_output(['git', '-C', os.environ['CM_BUILD_DIR'], 'rev-parse', 'HEAD'], text=True).strip(), 'runId': os.environ.get('CM_BUILD_ID'), 'testFlightUploadPerformed': False, 'appStoreReviewRequested': False}
manifest['externalNotificationSoundVerified'] = True
manifest['phoneLineVerified'] = True
manifest['phoneWheelVerified'] = True
manifest['voicemailPlayerVerified'] = True
manifest['callRecordingPlayerVerified'] = True
manifest['whatsAppInboxVerified'] = True
manifest['externalNotificationSoundSha256'] = notification_sound_sha256
manifest['locationSharedSoundVerified'] = True
manifest['locationSharedSoundSha256'] = location_sound_sha256
(output / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
print(json.dumps({key: manifest[key] for key in ['version', 'buildNumber', 'bundleIdentifier', 'ipaSha256', 'ipaBytes', 'productionAPNs', 'signatureVerified']}))
