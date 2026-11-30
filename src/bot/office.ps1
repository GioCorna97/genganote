# office.ps1 - operazioni Office via COM (Outlook, Excel, PowerPoint), una invocazione per chiamata.
# Uso: powershell -STA -File office.ps1 -ArgsFile <json>
# Il JSON di input contiene "op" e "resultFile"; il risultato {ok, result|error} viene scritto in resultFile (UTF-8 senza BOM).
# Nota: file ASCII (PowerShell 5.1 legge i .ps1 senza BOM come ANSI). Non si chiude mai Office/Outlook.
param([Parameter(Mandatory = $true)][string]$ArgsFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)

function Get-App([string]$progId, [bool]$visible) {
  $app = $null
  try { $app = [Runtime.InteropServices.Marshal]::GetActiveObject($progId) } catch { $app = $null }
  if ($null -eq $app) { $app = New-Object -ComObject $progId }
  # Visible e' un Boolean COM (VARIANT_TRUE = -1): passare $true, non l'Int32 -1 (Excel dava "Specified cast is not valid").
  # PowerPoint vuole MsoTriState (-1), Excel un Boolean: si prova prima il Boolean.
  if ($visible) {
    try { $app.Visible = $true } catch { $app.Visible = -1 }
  }
  return $app
}

function Clip([string]$t, [int]$n) {
  if ($null -eq $t) { return '' }
  if ($t.Length -gt $n) { return $t.Substring(0, $n) + '...' }
  return $t
}

# ---------- Excel ----------
function Open-Book($app, [string]$path, [bool]$readOnly) {
  $full = [IO.Path]::GetFullPath($path)
  if (-not (Test-Path -LiteralPath $full)) { throw "File non trovato: $full" }
  foreach ($wb in $app.Workbooks) {
    if ([string]$wb.FullName -ieq $full) { return @{ book = $wb; opened = $false } }
  }
  $wb = $app.Workbooks.Open($full, 0, $readOnly)
  return @{ book = $wb; opened = $true }
}

function Get-Sheet($book, $sheet) {
  if ($null -eq $sheet -or [string]$sheet -eq '') { return $book.ActiveSheet }
  if ($sheet -is [ValueType]) { return $book.Worksheets.Item([int]$sheet) }
  return $book.Worksheets.Item([string]$sheet)
}

function Op-ExcelRead($a) {
  $app = Get-App 'Excel.Application' $true
  $o = Open-Book $app ([string]$a.path) $true
  $book = $o.book
  try {
    $names = @()
    foreach ($s in $book.Worksheets) { $names += [string]$s.Name }
    $ws = Get-Sheet $book $a.sheet
    $rng = $ws.UsedRange
    if ($a.range) { $rng = $ws.Range([string]$a.range) }
    $rows = [int]$rng.Rows.Count
    $cols = [int]$rng.Columns.Count
    $takeCols = [Math]::Min($cols, 2000)
    $takeRows = [Math]::Min($rows, [Math]::Max(1, [Math]::Floor(2000 / $takeCols)))
    $truncated = ($takeRows -lt $rows) -or ($takeCols -lt $cols)
    $sub = $rng.Resize($takeRows, $takeCols)
    $v = $sub.Value2
    $vals = New-Object System.Collections.ArrayList
    if ($v -is [Array]) {
      $lb0 = $v.GetLowerBound(0)
      $lb1 = $v.GetLowerBound(1)
      for ($r = 0; $r -lt $takeRows; $r++) {
        $row = New-Object System.Collections.ArrayList
        for ($c = 0; $c -lt $takeCols; $c++) { [void]$row.Add($v.GetValue($lb0 + $r, $lb1 + $c)) }
        [void]$vals.Add($row)
      }
    } else {
      $row = New-Object System.Collections.ArrayList
      [void]$row.Add($v)
      [void]$vals.Add($row)
    }
    return @{
      file = [string]$book.FullName
      sheet = [string]$ws.Name
      sheets = $names
      usedRange = [string]$ws.UsedRange.Address(0, 0)
      range = [string]$sub.Address(0, 0)
      rows = $rows
      cols = $cols
      truncated = [bool]$truncated
      values = $vals.ToArray()
    }
  } finally {
    if ($o.opened) { $book.Close($false) }
  }
}

function Op-ExcelWrite($a) {
  $app = Get-App 'Excel.Application' $true
  $app.DisplayAlerts = $false
  $o = Open-Book $app ([string]$a.path) $false
  $book = $o.book
  if ($book.ReadOnly) { throw "Il file e' aperto in sola lettura in Excel: chiudilo (o salvalo) e riprova." }
  $ws = Get-Sheet $book $a.sheet
  $n = 0
  foreach ($p in $a.cells.PSObject.Properties) {
    $cell = $ws.Range([string]$p.Name)
    $val = $p.Value
    if ($null -eq $val) { $null = $cell.ClearContents() }
    elseif (($val -is [string]) -and $val.StartsWith('=')) { $cell.Formula = $val }
    elseif ($val -is [bool]) { $cell.Value2 = [bool]$val }
    elseif ($val -is [string]) { $cell.Value2 = [string]$val }
    else { $cell.Value2 = [double]$val }
    $n++
  }
  $book.Save()
  return @{ file = [string]$book.FullName; sheet = [string]$ws.Name; written = $n }
}

# ---------- PowerPoint ----------
function Open-Pres($app, [string]$path, [bool]$readOnly) {
  $full = [IO.Path]::GetFullPath($path)
  if (-not (Test-Path -LiteralPath $full)) { throw "File non trovato: $full" }
  foreach ($pr in $app.Presentations) {
    if ([string]$pr.FullName -ieq $full) { return @{ pres = $pr; opened = $false } }
  }
  $ro = 0
  if ($readOnly) { $ro = -1 }
  $pr = $app.Presentations.Open($full, $ro, 0, -1)
  return @{ pres = $pr; opened = $true }
}

function Op-PptRead($a) {
  $app = Get-App 'PowerPoint.Application' $true
  $o = Open-Pres $app ([string]$a.path) $true
  $p = $o.pres
  try {
    $slides = @()
    for ($k = 1; $k -le $p.Slides.Count; $k++) {
      $s = $p.Slides.Item($k)
      $title = ''
      if ($s.Shapes.HasTitle -eq -1) { $title = Clip ([string]$s.Shapes.Title.TextFrame.TextRange.Text) 300 }
      $shapes = @()
      for ($i = 1; $i -le $s.Shapes.Count; $i++) {
        $sh = $s.Shapes.Item($i)
        $txt = ''
        if ($sh.HasTextFrame -eq -1) { $txt = Clip ([string]$sh.TextFrame.TextRange.Text) 1000 }
        $shapes += @{ index = $i; name = [string]$sh.Name; type = [int]$sh.Type; text = $txt }
      }
      $notes = ''
      for ($j = 1; $j -le $s.NotesPage.Shapes.Count; $j++) {
        $ns = $s.NotesPage.Shapes.Item($j)
        try {
          if (([int]$ns.PlaceholderFormat.Type -eq 2) -and ($ns.HasTextFrame -eq -1)) {
            $notes = Clip ([string]$ns.TextFrame.TextRange.Text) 2000
          }
        } catch { }
      }
      $slides += @{ index = $k; title = $title; shapes = $shapes; notes = $notes }
    }
    return @{ file = [string]$p.FullName; slideCount = $p.Slides.Count; slides = $slides }
  } finally {
    if ($o.opened) { $p.Close() }
  }
}

function Replace-InRange($tr, [string]$find, [string]$rep) {
  $count = 0
  # After e' un Long (posizione): 0 = cerca dall'inizio del testo.
  $r = $tr.Replace($find, $rep, 0, -1)
  while (($null -ne $r) -and ($count -lt 10000)) {
    $count++
    $after = [int]($r.Start + $r.Length - 1)
    $r = $tr.Replace($find, $rep, $after, -1)
  }
  return $count
}

function Replace-InShape($sh, [string]$find, [string]$rep) {
  $n = 0
  if ([int]$sh.Type -eq 6) {
    for ($g = 1; $g -le $sh.GroupItems.Count; $g++) { $n += Replace-InShape $sh.GroupItems.Item($g) $find $rep }
    return $n
  }
  if ($sh.HasTable -eq -1) {
    $tbl = $sh.Table
    for ($r = 1; $r -le $tbl.Rows.Count; $r++) {
      for ($c = 1; $c -le $tbl.Columns.Count; $c++) {
        $n += Replace-InRange $tbl.Cell($r, $c).Shape.TextFrame.TextRange $find $rep
      }
    }
    return $n
  }
  if ($sh.HasTextFrame -eq -1) { $n += Replace-InRange $sh.TextFrame.TextRange $find $rep }
  return $n
}

function Op-PptReplace($a) {
  $find = [string]$a.find
  if ($find -eq '') { throw "Il testo da cercare e' vuoto." }
  $rep = [string]$a.replace
  $app = Get-App 'PowerPoint.Application' $true
  $o = Open-Pres $app ([string]$a.path) $false
  $p = $o.pres
  if ($p.ReadOnly -eq -1) { throw "Il file e' aperto in sola lettura in PowerPoint: chiudilo e riprova." }
  $idx = @()
  if ($null -ne $a.slide) { $idx = @([int]$a.slide) } else { for ($k = 1; $k -le $p.Slides.Count; $k++) { $idx += $k } }
  $total = 0
  $perSlide = @()
  foreach ($k in $idx) {
    if ($k -lt 1 -or $k -gt $p.Slides.Count) { throw "Slide $k non esiste (ce ne sono $($p.Slides.Count))" }
    $s = $p.Slides.Item($k)
    $c = 0
    for ($i = 1; $i -le $s.Shapes.Count; $i++) { $c += Replace-InShape $s.Shapes.Item($i) $find $rep }
    $perSlide += @{ slide = $k; replacements = $c }
    $total += $c
  }
  $p.Save()
  return @{ file = [string]$p.FullName; replacements = $total; perSlide = $perSlide }
}

function Op-PptSetShape($a) {
  $app = Get-App 'PowerPoint.Application' $true
  $o = Open-Pres $app ([string]$a.path) $false
  $p = $o.pres
  if ($p.ReadOnly -eq -1) { throw "Il file e' aperto in sola lettura in PowerPoint: chiudilo e riprova." }
  $k = [int]$a.slide
  if ($k -lt 1 -or $k -gt $p.Slides.Count) { throw "Slide $k non esiste (ce ne sono $($p.Slides.Count))" }
  $s = $p.Slides.Item($k)
  $sh = $null
  if ($a.shape -is [string]) {
    for ($i = 1; $i -le $s.Shapes.Count; $i++) {
      if ([string]$s.Shapes.Item($i).Name -ieq [string]$a.shape) { $sh = $s.Shapes.Item($i); break }
    }
    if ($null -eq $sh) { throw "Shape '$($a.shape)' non trovata nella slide $k" }
  } else {
    $si = [int]$a.shape
    if ($si -lt 1 -or $si -gt $s.Shapes.Count) { throw "Indice shape $si non valido (la slide ha $($s.Shapes.Count) shape)" }
    $sh = $s.Shapes.Item($si)
  }
  if ($sh.HasTextFrame -ne -1) { throw "La shape '$($sh.Name)' non contiene testo" }
  $txt = ([string]$a.text) -replace "`r`n|`n", "`r"
  $sh.TextFrame.TextRange.Text = $txt
  $p.Save()
  return @{ file = [string]$p.FullName; slide = $k; shape = [string]$sh.Name }
}

# ---------- Outlook ----------
function Op-OutlookMail($a) {
  $app = Get-App 'Outlook.Application' $false
  $m = $app.CreateItem(0)
  $m.To = [string]$a.to
  if ($a.cc) { $m.CC = [string]$a.cc }
  $m.Subject = [string]$a.subject
  if ($a.html) { $m.HTMLBody = [string]$a.body } else { $m.Body = [string]$a.body }
  $n = 0
  foreach ($f in @($a.attachments)) {
    if ($f) { $null = $m.Attachments.Add([string]$f); $n++ }
  }
  if ($a.send) {
    $m.Send()
    $state = 'inviata'
  } else {
    $m.Save()
    $m.Display()
    $state = 'bozza aperta'
  }
  return @{ state = $state; to = [string]$a.to; subject = [string]$a.subject; attachments = $n }
}

function Op-OutlookFind($a) {
  $app = Get-App 'Outlook.Application' $false
  $ns = $app.GetNamespace('MAPI')
  $inbox = $ns.GetDefaultFolder(6)
  $items = $inbox.Items
  $items.Sort('[ReceivedTime]', $true)
  $days = 7
  if ($null -ne $a.days) { $days = [double]$a.days }
  $max = 10
  if ($null -ne $a.max) { $max = [int]$a.max }
  $cutoff = (Get-Date).AddDays(-1 * $days)
  $q = ([string]$a.query).ToLower()
  $out = New-Object System.Collections.ArrayList
  $scan = [Math]::Min([int]$items.Count, 2000)
  for ($i = 1; ($i -le $scan) -and ($out.Count -lt $max); $i++) {
    $it = $items.Item($i)
    if ([int]$it.Class -ne 43) { continue }
    $rt = [datetime]$it.ReceivedTime
    if ($rt -lt $cutoff) { break }
    $subj = [string]$it.Subject
    $from = [string]$it.SenderName
    if (($q -eq '') -or $subj.ToLower().Contains($q) -or $from.ToLower().Contains($q)) {
      $body = [string]$it.Body
      if ($body.Length -gt 500) { $body = $body.Substring(0, 500) }
      [void]$out.Add(@{
        entryId = [string]$it.EntryID; from = $from; fromAddress = [string]$it.SenderEmailAddress
        subject = $subj; received = $rt.ToString('yyyy-MM-dd HH:mm'); body = $body
      })
    }
  }
  return @{ count = $out.Count; items = $out.ToArray() }
}

function Op-OutlookReply($a) {
  $app = Get-App 'Outlook.Application' $false
  $ns = $app.GetNamespace('MAPI')
  $orig = $ns.GetItemFromID([string]$a.entryId)
  if ($a.replyAll) { $r = $orig.ReplyAll() } else { $r = $orig.Reply() }
  $esc = [System.Net.WebUtility]::HtmlEncode([string]$a.body) -replace "`r`n|`n", '<br>'
  $ins = "<div>$esc</div><br>"
  $cur = [string]$r.HTMLBody
  $m = [regex]::Match($cur, '(?i)<body[^>]*>')
  if ($m.Success) { $new = $cur.Insert($m.Index + $m.Length, $ins) } else { $new = $ins + $cur }
  $r.HTMLBody = $new
  $subj = [string]$r.Subject
  $to = [string]$r.To
  if ($a.send) {
    $r.Send()
    $state = 'inviata'
  } else {
    $r.Save()
    $r.Display()
    $state = 'bozza aperta'
  }
  return @{ state = $state; subject = $subj; to = $to }
}

# ---------- dispatch ----------
$result = $null
try {
  $a = [IO.File]::ReadAllText($ArgsFile, $utf8).TrimStart([char]0xFEFF) | ConvertFrom-Json
  $data = switch ([string]$a.op) {
    'excel_read'        { Op-ExcelRead $a }
    'excel_write'       { Op-ExcelWrite $a }
    'ppt_read'          { Op-PptRead $a }
    'ppt_replace_text'  { Op-PptReplace $a }
    'ppt_set_shape_text' { Op-PptSetShape $a }
    'outlook_mail'      { Op-OutlookMail $a }
    'outlook_find_mail' { Op-OutlookFind $a }
    'outlook_reply'     { Op-OutlookReply $a }
    default { throw "Operazione Office sconosciuta: $($a.op)" }
  }
  $result = @{ ok = $true; result = $data }
} catch {
  $line = $_.InvocationInfo.ScriptLineNumber
  $result = @{ ok = $false; error = ($_.Exception.Message + " (office.ps1 riga $line)") }
}
$json = $result | ConvertTo-Json -Depth 12 -Compress
[IO.File]::WriteAllText([string]$a.resultFile, $json, $utf8)
