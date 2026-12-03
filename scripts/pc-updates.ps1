$ErrorActionPreference='Stop'
$session=New-Object -ComObject Microsoft.Update.Session
$search=$session.CreateUpdateSearcher().Search('IsInstalled=0 and IsHidden=0')
$items=@(for($i=0;$i -lt $search.Updates.Count;$i++){ $u=$search.Updates.Item($i); @{title=$u.Title;driver=($u.Type -eq 2);optional=(!$u.AutoSelectOnWebSites)} })
$system=New-Object -ComObject Microsoft.Update.SystemInfo
@{items=$items;rebootRequired=$system.RebootRequired} | ConvertTo-Json -Compress -Depth 4
