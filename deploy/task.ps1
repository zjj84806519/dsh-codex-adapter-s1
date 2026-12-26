param([string]$Name,[string]$Exe,[string]$Backup,[string]$StateDir)
$ErrorActionPreference='Stop'
$user=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$old=Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
if($old){
    $old | Select-Object TaskName,State | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Backup "$Name.json")
    Export-ScheduledTask -TaskName $Name | Set-Content -Encoding Unicode -LiteralPath (Join-Path $Backup "$Name.xml")
    if($old.State -eq 'Running'){
        if($Name -ne 'DSH Windows Queue Receiver'){throw 'Bridge already running. Reuse it with --existing-bridge.'}
        $p=Get-Content -Raw (Join-Path $StateDir 'receiver-process.json') | ConvertFrom-Json
        @{pid=$p.pid;runId=$p.runId}|ConvertTo-Json -Compress|Set-Content -Encoding Ascii (Join-Path $StateDir 'receiver-stop.json')
        for($i=0;$i -lt 60 -and (Get-ScheduledTask -TaskName $Name).State -eq 'Running';$i++){Start-Sleep 1}
        if((Get-ScheduledTask -TaskName $Name).State -eq 'Running'){throw 'Receiver has not stopped'}
    }
}
$act=New-ScheduledTaskAction -Execute $Exe -Argument $env:QUEUE_ACTION -WorkingDirectory $StateDir
$trig=New-ScheduledTaskTrigger -AtLogOn -User $user
$trig.Delay='PT30S'
$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 6 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $Name -Action $act -Trigger $trig -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $Name
Start-Sleep 3
if((Get-ScheduledTask -TaskName $Name).State -ne 'Running'){throw "$Name failed to start"}
