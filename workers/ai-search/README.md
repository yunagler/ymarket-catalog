# חיפוש AI באתר (ymarket-ai-search)

Worker קטן ב-Cloudflare שעונה בכתובת `ymarket.co.il/ai-search`. דף החיפוש (`/search`) שולח אליו את מה שהלקוח כתב או את התמונה שצילם, ומקבל בחזרה מוצרים מהקטלוג עם סיבה לכל אחד.

## איך זה עובד
1. Claude Haiku 5.5, דרך Amazon Bedrock, מבין מה הלקוח צריך (גם מתמונה) והופך את זה לקבוצות של מילות חיפוש.
2. ה-Worker מחפש את המילים בקטלוג האמיתי (`/data/products.json`), בלי AI.
3. Claude Haiku בוחר מתוך המועמדים את מה שבאמת מתאים, וכותב למה.

אם ה-AI לא זמין, הלקוח מקבל את החיפוש הרגיל, והחיפוש במילים באתר עובד גם בלי ה-Worker.

## עלות
כל חיפוש הוא שתי קריאות ל-Claude Haiku 5.5, והחיוב בחשבון AWS לפי [מחירון Bedrock](https://aws.amazon.com/bedrock/pricing/). הגבלה: 20 חיפושי AI בדקה לכל גולש. כדאי להגדיר גם התראת תקציב (AWS Budgets), כי אין כאן תקרה כוללת לכל הגולשים יחד.

## העלאה לאוויר (פעם אחת)
```
cd workers/ai-search
npm install
npx wrangler login
npx wrangler secret put AWS_BEARER_TOKEN_BEDROCK
npx wrangler deploy
```
הסוד הוא Amazon Bedrock API key. למשתמש ה-IAM של המפתח צריכה להיות ההרשאה `AmazonBedrockMantleInferenceAccess`, ו-Claude Haiku 5.5 צריך להיות פתוח בחשבון באזור שב-`AWS_REGION` (בקובץ `wrangler.toml`). כשהמפתח פג, האתר חוזר לחיפוש הרגיל בלי הודעה, לכן כדאי לרשום תזכורת להחלפה.

בדיקה שה-AI באמת ענה: בתשובה צריך להופיע `"ai": true`. `false` אומר שחזר רק החיפוש הרגיל.

ה-route בקובץ `wrangler.toml` דורש שהדומיין ymarket.co.il יהיה באותו חשבון Cloudflare.

## בדיקה בלי חשבון ובלי עלות
```
npm test
```
הבדיקה מריצה את כל המסלול מול הקטלוג האמיתי, עם תשובות מדומות במקום ה-API.

## קבצים
- `src/index.js`: ה-Worker.
- `src/match.js`: התאמת מילים בעברית (תחיליות ו/ה/ב/ל/מ/ש/כ, רבים). העותק לדפדפן נמצא ב-`js/ym-match.js`, וצריך לשמור על שניהם זהים.
