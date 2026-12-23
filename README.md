# TRAFFIC RECON · 실시간 교통 감시 지도

공개 도로 실시간 데이터를 위성지도 위에 표시하는 프로토타입입니다.

## 표시하는 데이터 (전부 실제 공개 실시간 데이터)
- **사고·돌발** — 국토교통부 국가교통정보센터 실시간 돌발상황(`https://www.its.go.kr/map/getMarkers`):
  사고 / 고장차 / 낙하물(장애물) / 공사·작업 / 기상(강우·강설·강풍) / 차량증가·정체 / 이벤트·홍보
- **정체·서행** — 국가교통정보센터 실시간 고속도로 소통 링크(`https://www.its.go.kr/map/getLinks`):
  제한속도 대비 통행속도 40% 미만 = 정체(다홍), 40~80% = 서행(주황), 80% 이상 = 원활
- **CCTV** — 국가교통정보센터 CCTV 목록(`getMarkers type=CCTV`), 알림 지점 반경 내 거리순 자동 매칭.
  실시간 HLS 스트림(`appUrl + "!hls"`)은 브라우저에서 hls.js로 인라인 재생.
- **교차검증 집계** — 한국도로공사 실시간 소통 데이터(`data.ex.co.kr`) 전국 VDS 콘존 등급.

## 파일
- `index.html`, `css/style.css`, `js/app.js` — 화면 (Leaflet + Esri World Imagery, hls.js)
- `data/live.json` — 수집 시각 기준 실시간 스냅샷 (수집 스크립트로 갱신)
- `vendor/` — leaflet, hls.js (오프라인 번들)

## 갱신
`data/live.json`을 새로 수집해 커밋/푸시하면 페이지가 60초 이내에 자동으로 새 데이터를 읽습니다.
