#!/usr/bin/env python3
"""Validate Codemagic's named stored identity without retrieving new secrets."""
import datetime
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess

signing = Path(os.environ['ASSISTED_CI_TEMP']) / 'assisted-ios63-signing'
signing.mkdir(mode=0o700, exist_ok=False)
source = Path(os.environ['ASSISTED_STORED_PROFILE_PATH']).resolve(strict=True)
assert source.is_file() and source.suffix == '.mobileprovision', 'Stored profile unavailable'
profile_xml = subprocess.check_output(['security', 'cms', '-D', '-i', str(source)], stderr=subprocess.DEVNULL)
profile = plistlib.loads(profile_xml)
entitlements = profile.get('Entitlements', {})
bundle = 'uk.tyrerescue.assistedchat'
team = 'BXK52CMHR2'
assert profile.get('TeamIdentifier') == [team], 'Wrong signing team'
assert entitlements.get('application-identifier') == team + '.' + bundle, 'Wrong profile application'
assert entitlements.get('com.apple.developer.team-identifier') == team, 'Wrong profile entitlement team'
assert entitlements.get('aps-environment') == 'production', 'The profile does not permit production push notifications'
assert entitlements.get('get-task-allow') is False, 'A development profile cannot be used'
assert not profile.get('ProvisionedDevices') and not profile.get('ProvisionsAllDevices'), 'An App Store distribution profile is required'
assert profile['ExpirationDate'] > datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None) + datetime.timedelta(days=1), 'The existing profile is expired or expires too soon'
uuid = profile['UUID']
assert re.fullmatch(r'[0-9A-Fa-f-]{36}', uuid), 'Invalid profile UUID'
assert isinstance(profile.get('Name'), str) and profile['Name'], 'Invalid profile name'
identities = subprocess.check_output(['security', 'find-identity', '-v', '-p', 'codesigning'], text=True)
candidates = []
for certificate in profile.get('DeveloperCertificates', []):
    fingerprint = hashlib.sha1(certificate).hexdigest().upper()
    if fingerprint in identities:
        candidates.append((fingerprint, certificate))
assert len(candidates) == 1, 'Expected one installed private-key identity matching the stored profile'
fingerprint, certificate = candidates[0]
certificate_path = signing / 'certificate.der'
certificate_path.write_bytes(certificate)
assert subprocess.run(['openssl', 'x509', '-inform', 'DER', '-in', str(certificate_path), '-checkend', '86400', '-noout'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0, 'Stored certificate expired or expires too soon'
(signing / 'profile.mobileprovision').write_bytes(source.read_bytes())
data = {'uuid': uuid, 'profileName': profile['Name'], 'certificateSha1': fingerprint,
        'team': team, 'bundle': bundle, 'storedProfileReference': 'assisted_chat_app_store',
        'storedCertificateReference': 'vibeset_distribution', 'existingStoredIdentitiesOnly': True}
(signing / 'metadata.json').write_text(json.dumps(data))
print('Named stored App Store identity and production-push profile verified.')
