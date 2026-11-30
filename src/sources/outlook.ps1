# Legge (sola lettura) le email ricevute e inviate in un giorno tramite Outlook classico (COM, cached mode).
# Uso: powershell -File outlook.ps1 -Day 2026-11-17 -Out C:\...\mail.json
# Se Outlook non era aperto lo avvia in background e alla fine lo richiude.
param([string]$Day, [string]$Out, [int]$MaxIn = 80, [int]$MaxSent = 40)
$ErrorActionPreference = 'Stop'
$wasRunning = @(Get-Process OUTLOOK -ErrorAction SilentlyContinue).Count -gt 0
$start = [datetime]::ParseExact($Day, 'yyyy-MM-dd', $null)
$end = $start.AddDays(1)

function Clean([string]$b) {
  if (-not $b) { return '' }
  # taglia la cronologia citata (risposte/inoltri) e le righe vuote ripetute
  $cut = [regex]::Match($b, '(?m)^\s*(From:|Da:|De:|-----\s*Original|-----\s*Messaggio|_{10,}|On .+ wrote:|Il giorno .+ ha scritto:)')
  if ($cut.Success -and $cut.Index -gt 0) { $b = $b.Substring(0, $cut.Index) }
  $b = [regex]::Replace($b, '<https?://[^>]+>', '')
  $b = [regex]::Replace($b, '(\r?\n\s*){3,}', "`n`n").Trim()
  if ($b.Length -gt 1200) { $b = $b.Substring(0, 1200) + '…' }
  return $b
}

function Read-Folder($folder, [string]$timeProp, [int]$max, [string]$dir) {
  $items = $folder.Items
  $items.Sort("[$timeProp]", $true)
  $res = @()
  foreach ($m in $items) {
    if ($m.Class -ne 43) { continue }            # solo MailItem
    $t = $m.$timeProp
    if ($t -ge $end) { continue }
    if ($t -lt $start) { break }
    $to = @(); foreach ($r in $m.Recipients) { if ($r.Type -eq 1) { $to += $r.Name } }
    $res += [pscustomobject]@{
      dir = $dir; time = $t.ToString('yyyy-MM-ddTHH:mm:ss'); subject = "$($m.Subject)"
      from = "$($m.SenderName)"; to = ($to -join ', '); cc = "$($m.CC)"
      conversation = "$($m.ConversationTopic)"; unread = [bool]$m.UnRead; importance = [int]$m.Importance
      body = (Clean "$($m.Body)")
    }
    if ($res.Count -ge $max) { break }
  }
  return $res
}

try {
  $ol = New-Object -ComObject Outlook.Application
  $ns = $ol.GetNamespace('MAPI')
  $inbox = Read-Folder $ns.GetDefaultFolder(6) 'ReceivedTime' $MaxIn 'in'
  $sent = Read-Folder $ns.GetDefaultFolder(5) 'SentOn' $MaxSent 'out'
  $all = @($inbox) + @($sent)
  $json = ConvertTo-Json -InputObject @{ ok = $true; day = $Day; mails = $all } -Depth 4 -Compress
  [IO.File]::WriteAllText($Out, $json, (New-Object Text.UTF8Encoding $false))
} catch {
  $json = ConvertTo-Json -InputObject @{ ok = $false; error = "$($_.Exception.Message)" } -Compress
  [IO.File]::WriteAllText($Out, $json, (New-Object Text.UTF8Encoding $false))
} finally {
  if (-not $wasRunning -and $ol) { try { $ol.Quit() } catch {} }
}
