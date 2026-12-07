!define PILCROW_EXPLORER_VERB "Software\Classes\*\shell\app.pilcrow.editor"
!define PILCROW_FOLDER_VERB "Software\Classes\Directory\shell\app.pilcrow.editor"
!define PILCROW_OPEN_WITH "Software\Classes\Applications\${MAINBINARYNAME}.exe"

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "${PILCROW_EXPLORER_VERB}" "" "Open with Pilcrow"
  WriteRegStr SHCTX "${PILCROW_EXPLORER_VERB}" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr SHCTX "${PILCROW_EXPLORER_VERB}" "NeverDefault" ""
  WriteRegStr SHCTX "${PILCROW_EXPLORER_VERB}" "MultiSelectModel" "Single"
  WriteRegStr SHCTX "${PILCROW_EXPLORER_VERB}\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'

  WriteRegStr SHCTX "${PILCROW_FOLDER_VERB}" "" "Open folder with Pilcrow"
  WriteRegStr SHCTX "${PILCROW_FOLDER_VERB}" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr SHCTX "${PILCROW_FOLDER_VERB}" "NeverDefault" ""
  WriteRegStr SHCTX "${PILCROW_FOLDER_VERB}" "MultiSelectModel" "Single"
  WriteRegStr SHCTX "${PILCROW_FOLDER_VERB}\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'

  ; Register in the standard Open with picker without assigning extension defaults.
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}" "FriendlyAppName" "Pilcrow"
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".txt" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".md" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".markdown" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".mdown" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".json" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".jsonc" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".yaml" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".yml" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".js" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".mjs" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".cjs" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".ts" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".mts" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".cts" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".tsx" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".jsx" ""
  WriteRegStr SHCTX "${PILCROW_OPEN_WITH}\SupportedTypes" ".java" ""
  !insertmacro UPDATEFILEASSOC
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey SHCTX "${PILCROW_EXPLORER_VERB}"
  DeleteRegKey SHCTX "${PILCROW_FOLDER_VERB}"
  DeleteRegKey SHCTX "${PILCROW_OPEN_WITH}"
  !insertmacro UPDATEFILEASSOC
!macroend
