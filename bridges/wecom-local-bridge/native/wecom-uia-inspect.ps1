<#
.SYNOPSIS
  EchoRelay read-only Windows UI Automation (UIA) probe for Enterprise WeChat (WXWork.exe).
  Zero external dependencies — uses Windows built-in UIAutomationClient (.NET / PowerShell 5.1+).

.DESCRIPTION
  Safely inspects whether WXWork.exe exposes chat list, message list, and composer controls
  via official Windows UI Automation without injecting DLLs, reading memory, or sending messages.
  Privacy-safe: outputs only control types, automation IDs, bounding boxes, and string lengths
  (never dumps actual message or contact text).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\bridges\wecom-local-bridge\native\wecom-uia-inspect.ps1 -Mode status
  powershell -ExecutionPolicy Bypass -File .\bridges\wecom-local-bridge\native\wecom-uia-inspect.ps1 -Mode inspect -Depth 4
#>

param(
  [ValidateSet("status", "inspect")]
  [string]$Mode = "status",
  [int]$Depth = 4,
  [int]$MaxChildren = 12
)

$ErrorActionPreference = "Stop"

try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
} catch {
  $err = [ordered]@{
    ok            = $false
    error_code    = "UIA_UNAVAILABLE"
    error_message = "Failed to load Windows UIAutomationClient assemblies: $($_.Exception.Message)"
  }
  $err | ConvertTo-Json -Depth 4
  exit 1
}

$procs = @(Get-Process -Name "WXWork" -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 })
if ($procs.Count -eq 0) {
  $res = [ordered]@{
    ok             = $true
    running        = $false
    process_name   = "WXWork"
    status_summary = "未检测到正在运行的 Windows 企业微信主窗口 (WXWork.exe)"
  }
  $res | ConvertTo-Json -Depth 4
  exit 0
}

$proc = $procs[0]
$root = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)

function Convert-Rect($rect) {
  if ($null -eq $rect -or [double]::IsInfinity($rect.Width) -or [double]::IsInfinity($rect.Height)) {
    return $null
  }
  return @([int]$rect.X, [int]$rect.Y, [int]$rect.Width, [int]$rect.Height)
}

function Inspect-Node($el, [int]$currentDepth, [int]$maxDepth, [int]$limit) {
  $c = $el.Current
  $node = [ordered]@{
    control_type  = $c.ControlType.ProgrammaticName
    class_name    = $c.ClassName
    automation_id = $c.AutomationId
    name_len      = if ($c.Name) { $c.Name.Length } else { 0 }
    frame         = Convert-Rect $c.BoundingRectangle
  }
  if ($currentDepth -lt $maxDepth) {
    $children = $el.FindAll(
      [System.Windows.Automation.TreeScope]::Children,
      [System.Windows.Automation.Condition]::TrueCondition
    )
    $node.child_count = $children.Count
    if ($children.Count -gt 0) {
      $list = @()
      $take = [Math]::Min($children.Count, $limit)
      for ($i = 0; $i -lt $take; $i++) {
        $list += Inspect-Node $children[$i] ($currentDepth + 1) $maxDepth $limit
      }
      $node.children = $list
    }
  }
  return $node
}

if ($Mode -eq "status") {
  $lists = $root.FindAll(
    [System.Windows.Automation.TreeScope]::Descendants,
    (New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::List
    ))
  )
  $edits = $root.FindAll(
    [System.Windows.Automation.TreeScope]::Descendants,
    (New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Edit
    ))
  )
  $status = [ordered]@{
    ok                = $true
    running           = $true
    pid               = $proc.Id
    process_name      = $proc.ProcessName
    window_class      = $root.Current.ClassName
    window_frame      = Convert-Rect $root.Current.BoundingRectangle
    list_controls     = $lists.Count
    edit_controls     = $edits.Count
    uia_exposed       = (($lists.Count -gt 0) -or ($edits.Count -gt 0))
    status_summary    = "Windows 企业微信运行中 (PID $($proc.Id)) · UIA 列表控件 $($lists.Count) 个 · 编辑框 $($edits.Count) 个"
  }
  $status | ConvertTo-Json -Depth 4
  exit 0
}

$result = [ordered]@{
  ok           = $true
  pid          = $proc.Id
  process_name = $proc.ProcessName
  depth        = $Depth
  tree         = Inspect-Node $root 0 $Depth $MaxChildren
}
$result | ConvertTo-Json -Depth ($Depth + 8)
