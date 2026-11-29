# Logs the incident as an Azure Boards work item ("Log root cause" in the report's Figure 3.1).
# Uses the pipeline's own access token; nothing secret is stored in the code.
param(
  [Parameter(Mandatory = $true)][string]$Title,
  [Parameter(Mandatory = $true)][string]$File
)
$ErrorActionPreference = 'Stop'
$token = $env:SYSTEM_ACCESSTOKEN
$org = $env:SYSTEM_COLLECTIONURI
$project = $env:SYSTEM_TEAMPROJECT
if (-not $token -or -not (Test-Path $File)) {
  Write-Host "##vso[task.logissue type=warning]Incident file or access token missing: work item not created"
  exit 0
}
$text = Get-Content -Raw -Path $File
$html = '<pre>' + [System.Net.WebUtility]::HtmlEncode($text) + '</pre>'
$headers = @{ Authorization = "Bearer $token" }

foreach ($type in @('Bug', 'Issue', 'Task')) {
  $field = if ($type -eq 'Bug') { 'Microsoft.VSTS.TCM.ReproSteps' } else { 'System.Description' }
  $ops = @(
    @{ op = 'add'; path = '/fields/System.Title'; value = $Title },
    @{ op = 'add'; path = "/fields/$field"; value = $html },
    @{ op = 'add'; path = '/fields/System.Tags'; value = 'incident; deployment' }
  )
  $body = ConvertTo-Json -InputObject $ops -Depth 5
  $uri = $org + [uri]::EscapeDataString($project) + '/_apis/wit/workitems/$' + $type + '?api-version=7.1'
  try {
    $wi = Invoke-RestMethod -Method Post -Uri $uri -Headers $headers -ContentType 'application/json-patch+json' -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
    Write-Host "Root cause logged as $type #$($wi.id): $($wi._links.html.href)"
    exit 0
  } catch {
    Write-Host "Could not create a $type work item: $($_.Exception.Message)"
  }
}
Write-Host "##vso[task.logissue type=warning]No work item created. Allow the project build service to 'Edit work items', or log the incident by hand."
exit 0
