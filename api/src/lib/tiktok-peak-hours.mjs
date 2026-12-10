// Owner 23.11.2026: only audience peaks after 09:00 Asia/Yerevan.
// TikTok account @dasbroadcast, audience_activity 01–21.11.2026 (UTC),
// converted to UTC+4. Keep existing 90-minute starts inside the peak plateau.
export const PEAK_POLICY_VERSION='tiktok-moscow-morning-evening-2026-12-10';
export const YEREVAN_SCHEDULE={weekdays:['16:00','17:30','19:00'],weekends:['14:00','15:30','17:00','18:30','20:00']};
// Owner 10.12.2026: TikTok posts at the audience's own morning and evening peak — Russian UGC on
// Moscow time: one reel 08:00–09:59, one reel 19:00–21:59 (UTC+3). Vietnamese work uses Vietnam time.
export const TIKTOK_WINDOWS_MOSCOW=[[8,10],[19,22]];
export function tiktokWindowStart(now=Date.now()){
 const local=new Date(Number(now)+3*3600_000);
 if(!Number.isFinite(local.getTime()))return null;
 const hour=local.getUTCHours(),w=TIKTOK_WINDOWS_MOSCOW.find(([a,b])=>hour>=a&&hour<b);
 if(!w)return null;
 return Date.UTC(local.getUTCFullYear(),local.getUTCMonth(),local.getUTCDate(),w[0])-3*3600_000;
}
export function isTikTokPeakTime(now=Date.now()){return tiktokWindowStart(now)!==null;}
