# Deploys the overlay server to Google Cloud Run. Run it in your own terminal after `gcloud init`:
#   powershell -ExecutionPolicy Bypass -File overlay\deploy-cloud-run.ps1 -Project my-project-id
# Secret values are typed into a hidden prompt or generated here; they are never printed.
param(
  [Parameter(Mandatory)][string]$Project,
  # us-central1: Cloud Run's free outbound data covers North America only.
  [string]$Region = 'us-central1',
  [string]$Service = 'browser-agent-server',
  # One instance keeps a runaway client from spending more than one instance's worth of the free tier.
  [int]$MaxInstances = 1
)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot   # the overlay folder holds the Dockerfile

function Invoke-Gcloud { & gcloud @args; if ($LASTEXITCODE -ne 0) { throw "gcloud $($args -join ' ') failed" } }

Invoke-Gcloud config set project $Project
Invoke-Gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com
$number = (& gcloud projects describe $Project --format 'value(projectNumber)')
$runAccount = "serviceAccount:$number-compute@developer.gserviceaccount.com"

# Writes through a file: piping a string to gcloud in PowerShell adds a newline to the secret.
function Set-SecretOnce([string]$Name, [scriptblock]$Value) {
  & gcloud secrets describe $Name *> $null
  if ($LASTEXITCODE -eq 0) { Write-Host "Secret $Name exists; keeping it."; return }
  $file = New-TemporaryFile
  try {
    [IO.File]::WriteAllText($file.FullName, (& $Value))
    Invoke-Gcloud secrets create $Name --replication-policy automatic --data-file $file.FullName
  } finally { Remove-Item $file.FullName -Force }
  Invoke-Gcloud secrets add-iam-policy-binding $Name --member $runAccount --role roles/secretmanager.secretAccessor --quiet
}

Set-SecretOnce 'anthropic-api-key' {
  $secure = Read-Host 'Paste your Anthropic API key (input hidden)' -AsSecureString
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
  if (-not $plain.StartsWith('sk-ant-')) { throw 'That does not look like an Anthropic API key (sk-ant-...).' }
  $plain
}
Set-SecretOnce 'agent-token' {
  $bytes = [byte[]]::new(36); [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $token = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')   # 48 chars, URL-safe
  Set-Clipboard $token
  Write-Host 'Generated the access token and copied it to your clipboard. Paste it into the extension Options page.'
  $token
}

# --allow-unauthenticated: browsers cannot send Google credentials on a WebSocket; AGENT_TOKEN guards access.
# --timeout 900: Cloud Run bills every second a WebSocket is open, and the extension keeps it open while an
# overlay is up; 15 minutes covers a task, then the extension's Reconnect opens a fresh one.
Invoke-Gcloud run deploy $Service --source . --region $Region --allow-unauthenticated `
  --timeout 900 --max-instances $MaxInstances --min-instances 0 --cpu 1 --memory 512Mi --session-affinity `
  --set-secrets 'ANTHROPIC_API_KEY=anthropic-api-key:latest,AGENT_TOKEN=agent-token:latest'

# Each deploy stores a new image; keep the newest 2 so storage stays inside the 0.5 GB free allowance.
$policy = New-TemporaryFile
try {
  [IO.File]::WriteAllText($policy.FullName, '[{"name":"keep-newest","action":{"type":"Keep"},"mostRecentVersions":{"keepCount":2}},{"name":"delete-rest","action":{"type":"Delete"},"condition":{"tagState":"any"}}]')
  Invoke-Gcloud artifacts repositories set-cleanup-policies cloud-run-source-deploy --location $Region --policy $policy.FullName --no-dry-run --quiet
} finally { Remove-Item $policy.FullName -Force }

$url = & gcloud run services describe $Service --region $Region --format 'value(status.url)'
Write-Host "`nDeployed. In the extension Options page use server address: $($url -replace '^https://', 'wss://')"
Write-Host 'To read the access token again: gcloud secrets versions access latest --secret agent-token'
