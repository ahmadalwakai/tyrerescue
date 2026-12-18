Pod::Spec.new do |s|
  s.name           = 'TrPhone'
  s.version        = '1.0.0'
  s.summary        = 'Tyre Rescue phone line: rings the iPhone like a real call and answers through Vonage.'
  s.description    = s.summary
  s.author         = 'Tyre Rescue'
  s.homepage       = 'https://www.tyrerescue.uk'
  s.license        = { :type => 'Proprietary' }
  s.platforms      = { :ios => '15.1' }
  s.source         = { :git => '' }
  s.static_framework = true
  s.swift_version  = '5.9'

  s.dependency 'ExpoModulesCore'
  # Vonage's in-app voice library (calls over the internet, joined to our line).
  s.dependency 'VonageClientSDKVoice', '2.9.0'

  s.frameworks = 'CallKit', 'PushKit', 'AVFAudio'
  s.source_files = '**/*.swift'
end
