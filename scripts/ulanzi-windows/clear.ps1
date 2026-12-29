$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -Namespace LTDeck -Name Window -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern System.IntPtr GetForegroundWindow();
'@
$handle = [LTDeck.Window]::GetForegroundWindow()
$root = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
if (!$root -or (Get-Process -Id $root.Current.ProcessId).ProcessName -ne 'legal-terminal') { return }
$edit = [System.Windows.Automation.ControlType]::Edit
function Test-Prompt($element) {
    if (!$element -or $element.Current.ControlType -ne $edit -or $element.Current.IsPassword -or
        !$element.Current.IsEnabled -or $element.Current.IsOffscreen) { return $false }
    $label = $element.Current.Name + ' ' + $element.Current.HelpText
    return $label -match '에게 요청|궁금한 점을 물어보세요|@로 파일 첨부'
}
$focus = [System.Windows.Automation.AutomationElement]::FocusedElement
if ($focus -and $focus.Current.ControlType -eq $edit) {
    if (!(Test-Prompt $focus)) { return }
    $target = $focus
} else {
    $condition = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $edit)
    $matchesFound = @($root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition) |
        Where-Object { Test-Prompt $_ })
    if ($matchesFound.Count -ne 1 -or [LTDeck.Window]::GetForegroundWindow() -ne $handle) { return }
    $target = $matchesFound[0]
    $target.SetFocus()
}
$value = $target.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
if ($value.Current.IsReadOnly -or !$target.Current.HasKeyboardFocus -or
    [LTDeck.Window]::GetForegroundWindow() -ne $handle) { return }
$value.SetValue('')
if ($value.Current.Value -eq '') { 'ok' }
