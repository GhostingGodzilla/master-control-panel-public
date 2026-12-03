'use strict';
// A Windows notification banner (same mechanism as the Daily Hub and My PC alerts). Text is passed
// through stdin, never pasted into the script, so it cannot break out of the XML or PowerShell.
const win = require('./winproc');

const SCRIPT = `$ErrorActionPreference = 'Stop'
$title = [Console]::In.ReadLine(); $text = [Console]::In.ReadLine()
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] > $null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime] > $null
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text></text><text></text></binding></visual></toast>')
$nodes = $xml.GetElementsByTagName('text'); $nodes.Item(0).InnerText = $title; $nodes.Item(1).InnerText = $text
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Microsoft.Windows.PowerShell').Show([Windows.UI.Notifications.ToastNotification]::new($xml))`;

function toast(title, text, { powershell = win.powershell } = {}) {
  const line = value => String(value ?? '').replace(/[\r\n]+/g, ' ').slice(0, 300);
  return powershell(SCRIPT, { input: `${line(title)}\n${line(text)}\n`, timeout: 15000 }).catch(() => null);
}
module.exports = { toast };
