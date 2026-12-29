Option Explicit

Function Quote(value)
    Quote = Chr(34) & Replace(value, Chr(34), Chr(34) & Chr(34)) & Chr(34)
End Function

Dim args, command, index, exitCode
Set args = WScript.Arguments
If args.Count < 2 Then
    WScript.Quit 2
End If

command = Quote(args(0))
For index = 1 To args.Count - 1
    command = command & " " & Quote(args(index))
Next

Set args = CreateObject("WScript.Shell")
exitCode = args.Run(command, 0, True)
WScript.Quit exitCode
