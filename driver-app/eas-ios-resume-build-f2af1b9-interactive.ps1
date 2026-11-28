Set-Location 'C:\tyrerescue\driver-app'
$env:npm_config_cache = 'C:\Users\ADMINI~1\AppData\Local\Temp\npx-eas-latest-cache-codex'
Start-Transcript -Path 'C:\tyrerescue\driver-app\eas-ios-resume-build-f2af1b9-interactive.log' -Append
npx --yes eas-cli@latest build --platform ios --profile production --wait
$code = $LASTEXITCODE
Stop-Transcript
exit $code
