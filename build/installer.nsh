; 自定义 NSIS 安装脚本：安装前自动结束旧版本进程，避免文件占用导致安装失败
!macro customInit
  ; 结束旧版本主进程（不存在时 taskkill 返回非 0，不影响安装流程）
  nsExec::Exec 'taskkill /F /T /IM "ZXJ Barcode Scanner.exe"'
  Sleep 1000
!macroend
