# SSHDeck 遠端 Docker 自動配置

## 文件狀態

需求已確認，直接實作 SSHDeck 產品介面。這是既有 SSH 主機操作能力的後續變更；不回寫原始規格。

## 關聯

- 原規格：[SSH 主機操作介面與逐步建立指南](../../spec.md)
- 領域詞彙：`GLOSSARY.md` 的受管主機、主機別名、登入帳號、SSH 連線檢查及遠端命令

## 問題與目標

使用者已在 SSHDeck 登錄並信任遠端主機，但尚未配置容器管理環境時，仍須自行登入主機、查找作業系統安裝指令並手動啟動 Docker。SSHDeck 應在主機操作介面提供明確的自動配置入口，讓使用者對已選定的 SSH 主機執行受支援的 Docker 安裝與啟動，並看到逐步輸出及最後檢查結果。

此功能屬於 SSHDeck 自己的受管主機操作；不是 Agent System 的 Agent Bot Host 設定或 Bot 容器初始化功能。

## 範圍

### 包含

- 在 SSHDeck 選定主機的操作項目中提供「自動配置 Docker」按鈕。
- 按下前顯示精確主機別名、登入帳號、位址與操作影響，並要求使用者確認。
- 在遠端 Ubuntu 24.04／26.04、systemd 主機上，使用 Ubuntu 官方 `docker.io` 套件安裝缺少的 Docker Engine；若已安裝則不重複安裝。
- 以 systemd 啟用並啟動 Docker 服務，串流顯示安裝與檢查輸出。
- 需要 root 或 sudo 權限；先以非互動方式檢查，若只有互動 sudo 密碼可用，UI 才遮蔽詢問一次。密碼只透過 SSH stdin 傳送，不保存至設定／磁碟、不放入遠端命令、argv、URL 或 log；密碼錯誤時不進入安裝。
- 含 sudo 密碼的請求只允許經 HTTPS 或 localhost／loopback 傳輸；不安全傳輸時明確拒絕並指引使用者改用安全連線。
- 權限不足、作業系統不支援或套件／服務操作失敗時清楚回報，不宣稱成功。
- 執行完成後以登入帳號檢查 Docker daemon 是否可用；區分安裝成功但登入帳號沒有 Docker 權限的部分完成狀態。
- 沿用 SSHDeck 既有 host-key challenge、使用者確認、金鑰解鎖及取消／斷線語意；不得自動信任主機或重送遠端命令。
- 提供不接受瀏覽器任意命令的專用 UI adapter route；後端只執行產品內建的固定 Docker 配置命令。

### 不包含

- 不建立 VM、雲端主機或新的 SSH 主機設定。
- 不自動將登入帳號加入 `docker` 群組；該群組近似 root 權限，須另由管理者明確處理。
- 不修改既有 Docker daemon 設定、容器、映像、volume、網路、資料目錄或防火牆。
- 不遷移既有 Docker 資料，不在非 Ubuntu／非 systemd 環境安裝。
- 不屬於 Agent System Agent Bot 設定頁；不更動 Agent Bot runtime lifecycle、容器啟動策略或主機配置。
- 不建立或限制容器數量；Docker 主機本身不配置固定容器數量上限。

## 行為契約

1. 按鈕只對目前明確選取且已設定登入金鑰的 SSHDeck 主機可操作；畫面與確認視窗都顯示同一個目標。
2. 使用者確認後，SSHDeck 只送出固定命令，不接受 client 傳入的 shell command。
3. 遠端命令先檢查 Ubuntu 版本及 systemd；既有 Docker daemon 已可用時以冪等成功結束，不變更系統。
4. Docker CLI 缺少時，先驗證 root／`sudo -n` 或使用者當次提供的 sudo 密碼；再透過 `apt-get` 安裝 `docker.io`，並以 root 權限啟用／啟動 `systemctl enable --now docker`。密碼模式每個 root 操作都清除 sudo timestamp，僅由 SSH stdin 提供密碼。
5. 完成後以目前 SSH 登入帳號執行 Docker daemon probe。若帳號無權存取，顯示「Docker 已安裝並啟動，但登入帳號尚無 Docker 權限」，保留診斷並提供既有管理員指南入口；不得將其錯報成完整可用。
6. 操作輸出只在當前頁面顯示，不保存於 localStorage 或持久化主機設定。取消／中斷不會重送命令；畫面須說明遠端已開始的套件管理程序不保證會隨本機 SSH 中斷而停止。
7. 失敗不清除既有 Docker 資料或自動回復遠端系統；使用者可檢視輸出、修正環境後再明確重試。

## 驗收條件

- [x] SSHDeck 主機操作頁對選定且有登入金鑰的主機顯示「自動配置 Docker」；未選取或未設定金鑰時不可執行。
- [x] 確認視窗正確呈現唯一遠端目標、支援範圍、root／sudo 要求，以及不加入 Docker 群組、不改既有資料的安全界線。
- [x] 使用者取消確認時沒有建立 SSH 命令工作階段或呼叫配置 API。
- [x] 先前版本已在隔離 Ubuntu 24.04 WSL 主機驗證 Docker 安裝與冪等檢查；本次新增的 sudo 密碼路徑另以合成 SSH／UI 測試驗證，未宣稱已在使用者 WSL 實機驗證密碼安裝。
- [x] Chromium service fixture 驗證首次信任、指紋變更接受／拒絕、服務鎖定解鎖接受／拒絕、取消與斷線不重送、遠端失敗不重試；先前版本的真實 SSHDeck／WSL 安裝及 Health Check 證據列於下方。
- [x] 固定腳本在 Ubuntu 版本、systemd PID 1、systemctl 及 root／sudo 密碼驗證前置檢查通過前不會進入 apt；單元測試鎖定檢查順序，UI fixture 驗證不支援版本的失敗呈現。
- [x] Docker daemon 已啟動但登入帳號無權使用時，UI 以 exit 24 顯示部分完成且不自動加入 docker 群組。
- [x] 專用 UI route 不接受或轉送使用者提供的命令；瀏覽器任意 command payload 由 E2E 驗證遭拒。
- [x] Service UI token 不進入瀏覽器；E2E 核對頁面、命令輸出及遠端 command payload 不包含 service token／UI token。
- [x] Standalone Docker 配置 route 驗收。
- [x] Service mode Docker 配置 E2E 可在 `/sshdeck/` base path 執行。
- [x] focused 瀏覽器驗收涵蓋確認、取消、成功、非零失敗及 host-key challenge；錄製非空 WebM。
- [x] sudo 密碼只有在 exit 26 後才詢問；遮蔽輸入、成功／失敗／取消都不自動重複安裝，專用 route 只把密碼放入 SSH stdin buffer，結束後清零。
- [x] standalone 與 service adapter 都拒絕不安全密碼傳輸；錯誤請求不抵達遠端 SSH 命令。

## 實作與驗證結果

- 已新增 SSHDeck 主機操作頁的遠端 Docker 自動配置按鈕與固定命令 route；未修改 Agent System 的 Agent Bot Host 設定或 runtime lifecycle。
- `npm test`：108 passed、1 failed、33 skipped。唯一失敗為既有 `test/service-tunnel.test.js` fixture 指定不存在的 WSL distro `Ubuntu`（本機可用 distro 為 `Ubuntu-24.04`）；另一次指定該 distro 的 SSH integration 嘗試因 WSL systemd transient unit 要求互動認證而未能啟動，fixture 清理完成。sudo 密碼流程 focused tests 12 passed；`npm run verify:package` 通過。
- focused Docker setup Chromium E2E 連續執行 3 次皆通過；service fixture 驗證 `/sshdeck/` base path、確認／取消、信任／指紋變更接受及拒絕、服務鎖定解鎖接受及拒絕、權限不足部分完成、遠端非零狀態、SSH 中斷不重送、固定命令與 token 不外洩。
- 最新 mock E2E WebM：`test-results/e2e-video-2026-11-30T17-12-36-345Z/page@5c4f5c0ac08cc55c15c79af8f79a3c8a.webm`（驗證一次性 sudo 密碼提示與自動配置 UI 流程；使用合成測試密碼，非真實主機安裝驗收）。
- 固定腳本單元測試確認 Ubuntu 版本、systemd PID 1、systemctl 與 root／sudo 密碼驗證的 guard 順序先於 apt 套件安裝；UI fixture 驗證不支援 OS 與 exit 24 部分完成呈現。
- 新增一次性 sudo 密碼重試：固定 Docker route 以 `stdinData` buffer 傳送，沒有在 remote command、API 回應或持久資料中保存密碼；synthetic Playwright E2E 驗證輸入／重試／錯誤／取消，standalone route 測試確認 buffer 結束後清零。此合成驗證不代表在使用者 WSL 上實際輸入或驗證 sudo 密碼。
- 先前版本曾由 SSHDeck standalone UI 連線至隔離 `Ubuntu-24.04` WSL distro；驗收前確認 Docker CLI／daemon 不可用，安裝後 apt history 記錄 `apt-get install -y docker.io`，`docker info` 回報 ServerVersion `29.1.3`、Containers `0`、Running `0`，`systemctl` 回報 Docker 為 enabled／active。這是先前版本的安裝證據，不代表本次 sudo 密碼路徑已實機驗收。
- 先前首次實機安裝執行逾時於驗收腳本的 5 分鐘 UI 等待上限；安裝程序其後完成。接著在同一 WSL 主機經 SSHDeck UI 執行冪等檢查，介面回報配置成功。真實安裝證據來自隔離 distro 的 apt history 與安裝後 Docker Health Check；下列 real WebM 錄製的是先前版本成功的真實 UI 冪等驗收，不是本次 sudo 密碼流程，也不是首次套件安裝過程。
- 最新 real WebM：`test-results/e2e-video-real-docker-2026-11-29T13-29-34-328Z/page@e6580adcb2f6f7a02e1abcecea0954c1.webm`（驗證更新後的固定命令仍可在真實 WSL SSHDeck UI 冪等成功）。
- 僅清理本次 SSHDeck 暫存資料、臨時金鑰、authorized key 與臨時 sshd；隔離 distro 保留 Docker 環境供後續檢視。未建立容器、未設定容器數量上限，也未修改原有 `Ubuntu` distro。

## 驗證方式

- 單元測試核對固定腳本的 OS／sudo 權限／套件／daemon 行為及保留 SSH stdin 的遠端命令包裝。
- UI adapter 測試核對 standalone 與 service mode 的專用路由、遠端主機別名、固定命令、一次性 sudo stdin 及拒絕任意 command payload。
- Chromium E2E 以合成 SSHDeck 主機資料驗證主要按鈕互動與狀態；mock／fixture 結果不可宣稱為真實遠端安裝。
- 真實 WSL SSH 驗收使用本次獨立 `Ubuntu-24.04` distro、臨時 SSHDeck home 與金鑰，並關閉該 distro 的 Windows PATH 注入以避免誤連 Docker Desktop；保留安裝前狀態、apt history、安裝後 Docker Health Check 與精確清理結果，不讀取或修改使用者既有 inventory／key。
