# 寵物飽食度時間結算

驗收日期：2026-12-02（Asia/Taipei）。本機修復與驗證完成；以下測試紀錄於推送前建立，正式部署結果以該 commit 的 GitHub Actions 與唯讀 smoke 為準。修復範圍為自動觸發與結算時鐘；沒有變更扣除率、餵食成本、升級、對戰或學習評量規則，測試沒有修改正式資料。

原先 `triggerDecay` 只由 Zustand 的 `onRehydrateStorage` 呼叫；登入改由後端授權載入、並停用本機自動 hydration 後，這個回呼不再執行，正常使用也沒有計時觸發。

現在由 `usePetDecayClock` 在新 Session／工作區完成授權載入後補算時間，前景每分鐘檢查一次，回到分頁時重新結算。只有 `connected`／`saving`、身分與 Workspace／Class Scope 及 Store generation 一致的可寫入使用者可以觸發。唯讀 Viewer、投影模式、切換中、離線、409 衝突或永久保存錯誤時不執行。沿用原 Autosave、CSRF、RBAC、Revision CAS 與草稿保護。

「每分鐘檢查」不代表每分鐘扣分。仍依既有 `decayType` 的完整小時／24 小時間隔及 `decayAmount` 計算，保留未滿間隔的餘數。預設為每小時 2 點；方案預設可改成每日。明確設定 0 仍停用扣除。週末暫停與友善模式的規則不變，週末判斷維持既有瀏覽器本機日曆，不在此修復中改成另一種時區規則。

`ClassData.lastPetDecayAt?: number` 是新增的可選 JSON metadata，記錄該班已處理的時間界線；舊資料沒有此欄位時沿用 Workspace `lastOpened`。限班教師只保存所屬班級的時鐘，不修改伺服器保護的共用 Workspace 時鐘，因此重登入不會重扣，也不會令未授權班級漏扣。Owner／admin 載入完整工作區時，各班分別補算自己的剩餘時間。

封存班級的內容與時鐘保持原樣；重新開班及新增班級從當下開始。明確匯入備份或受控 Revision Restore 保留原快照的寵物數值，重新啟動使用中班級的時鐘，避免一次扣回備份或封存期間。一般重載／登入不重設時鐘。關閉網頁期間不發送定時請求，下次授權載入時補算。

不需要 SQL Migration：Node JSON、D1 snapshot 與 normalized class JSON projection 均保存完整班級物件。匯出／草稿保留此欄位；學生個資刪除與歷史不可復活的保護維持原樣。

舊版客戶端在一般 State PUT 省略可選時鐘時，保留伺服器已有的值；Owner 與 Teacher 均有回歸測試。封存班級只允許省略這項 metadata 的相容性差異，實際保存仍採可信的封存快照。省略時鐘並修改封存學生、明確改寫時鐘或封存標記，仍拒絕寫入。

## 驗證證據

2026-12-02 使用合成資料及本機 Miniflare D1 驗證；未連線操作正式資料庫。最終結果如下，重疊的單獨重跑不加入總數。

| 驗證 | 結果 |
| --- | --- |
| `npm run verify` | Exit 0；812/812 Node／API／D1 測試通過，另 94/94 遊戲規則檢查通過；0 失敗、0 取消、0 跳過 |
| Migration ledger、TypeScript、build、Worker dry-run | 8 個 checksum-locked migration 驗證通過；其餘全部通過；沒有套用 migration 或發布 |
| `tests/e2e/pet-decay.spec.ts` | 6/6 通過 |
| `conflict-recovery`、`draft-recovery`、`data-safety`、`pet-activities`、`game-features` E2E | 分別 8、10、6、6、8 項通過，共 38/38 |
| `tests/e2e-capacity/capacity-recovery.spec.ts` | 9/9 通過 |
| 上述相關瀏覽器測試合計 | 53/53 通過，0 失敗、0 跳過 |
| 匯入／還原／重開班相關隱私案例單獨重跑 | Node 與 D1 共 11/11 通過；已包含於完整 verify |

回歸涵蓋完整與部分間隔、每日／週末／零扣除、舊資料、封存與重開、匯入與還原、Node／D1 normalized reload、相同 Student ID 的限班教師、真正 409 暫停、Viewer 不寫入、閒置頁面與工作區切換。既有 CSRF、Tenant／Class Scope、個資刪除、草稿復原及容量錯誤保護均維持測試條件。

53 項為本次工作各階段已執行的相關 E2E 合計。38 項既有 E2E 在最後的封存時鐘省略相容性微調前通過；該微調另由最終完整 Node／D1 驗證及重跑的 6 項新 E2E 覆蓋，沒有宣稱 53 項是在最後一次單一執行中完成。

重跑瀏覽器測試時，沿用專案的服務啟停與合成帳號 fixture：

```powershell
$env:EPET_CI_KIND = 'e2e'
$env:EPET_CI_SPEC = 'tests/e2e/pet-decay.spec.ts'
node scripts/release-ci.mjs browser

# 相關回歸逐一使用相同指令，將 EPET_CI_SPEC 改為：
# tests/e2e/conflict-recovery.spec.ts
# tests/e2e/draft-recovery.spec.ts
# tests/e2e/data-safety.spec.ts
# tests/e2e/pet-activities.spec.ts
# tests/e2e/game-features.spec.ts

$env:EPET_CI_KIND = 'capacity'
$env:EPET_CI_SPEC = 'tests/e2e-capacity/capacity-recovery.spec.ts'
node scripts/release-ci.mjs browser
```

較早的完整執行曾因新時鐘未列入舊的全物件期待值而失敗，包含最後一組的 11 項隱私案例；已修正測試契約並完整重跑通過。隱私測試逐個 revision 記錄經操作時間範圍與 `lastOpened` 驗證的精確時鐘，其餘學生、班級、歷史、投影及其他 Workspace 仍完整比對；未全域忽略欄位、刪除測試或放寬隔離條件。

OneDrive 目錄曾出現 JSON rename `EPERM`，因此最後的完整 verify 在非 OneDrive 的獨立本機副本執行。該副本以相同 HEAD 加上本次修改建立、使用相同 lockfile 安裝；執行後核對 24 個修改檔案的 SHA-256 全部一致。此處僅於驗證完成後補充文件，沒有再次修改執行程式。原失敗及最終日誌保留於 ignored `output/`：`pet-decay-verify-acceptance-20261202.log`、`pet-decay-verify-final-20261202.log`、`pet-decay-privacy-acceptance-20261202.log`、`pet-decay-e2e-release-20261202.log`、`pet-decay-related/` 與 `pet-decay-capacity-e2e.log`。

## 上線前確認

- 不需要 D1 schema migration、Secrets 或 Cloudflare 設定變更。測試階段未發布 Worker；推送 main 會觸發既有部署流程，須另外核對 Actions 與 smoke 結果，不以本機通過宣告正式站已套用。
- 舊資料第一次授權載入時依原 `lastOpened` 補算；長期未開啟可能依原規則扣至 0。上線前應確認既有扣除率、每小時／每日及週末設定；不以此修復靜默重設寵物數值。
- 仍使用既有瀏覽器時間與本機週末日曆，沒有新增背景 Cron。跨時區或裝置時鐘異常不在本次變更範圍。
- Worker dry-run 仍有既有 Sentry 間接 Node builtin 相容性警告；未為此改動 compatibility flags，實際 Worker bundle 的既有執行測試通過。正式部署後的真實瀏覽器驗證尚未執行。
