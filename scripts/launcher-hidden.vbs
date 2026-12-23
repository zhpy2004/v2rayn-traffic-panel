' Hidden launcher for the desktop shortcut (launcher-hidden.vbs).
' Runs scripts\launcher.ps1 without a visible console window.
Option Explicit
Dim shell, fso, here, script
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
script = fso.GetParentFolderName(here) & "\scripts\launcher.ps1"
shell.CurrentDirectory = fso.GetParentFolderName(here)
shell.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & script & """", 0, False
