Option Explicit

Dim shell, fileSystem, projectDirectory, powershellScript, command
Set shell = CreateObject("WScript.Shell")
Set fileSystem = CreateObject("Scripting.FileSystemObject")

projectDirectory = fileSystem.GetParentFolderName(WScript.ScriptFullName)
powershellScript = fileSystem.BuildPath(projectDirectory, "run-desktop.ps1")
command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & powershellScript & """"

' Window style 0 keeps PowerShell, Node, and the launcher completely hidden.
shell.Run command, 0, False
