# 現場量圖 DWG

在 Android 手機上開啟 DWG / DXF 圖檔、縮放平移、開關圖層，並在圖上點兩點量尺寸、輸入現場實測值比對差異。

- 純前端 PWA，可「安裝應用程式」到主畫面、離線使用。
- 在 LINE / 檔案管理員用「分享」把 DWG 傳給本程式即可開啟。
- DWG 解析使用 [LibreDWG](https://www.gnu.org/software/libredwg/)（WebAssembly 版 [@mlightcad/libredwg-web](https://github.com/mlightcad/libredwg-web)），GPL-3.0。本程式同樣以 GPL-3.0 授權。

## Android App（APK）

推送到 main 後 GitHub Actions 會自動打包，下載：
https://github.com/920831tiger-glitch/field-dwg-viewer/releases/latest/download/field-dwg-viewer.apk

App 版會出現在 LINE / 檔案管理員的「開啟方式」與「分享」清單。`android/app/sideload.keystore` 是自用側載的固定簽章（不是機密），讓新版可以直接覆蓋安裝。
