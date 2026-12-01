const bcrypt = require("bcrypt");
const { pool } = require("../db");

/**
 * KALICI SİLME — yalnızca GM (Platform Admin), kendi şifresini girerek.
 *
 * Bir SANTRAL ya da bir HOLDING (işletme kaydı), bağlı her şeyiyle TEK İŞLEMDE silinir:
 * ya hepsi silinir ya hiçbiri (bir hata olursa her şey geri alınır).
 *
 *  Santral silinince : o santralin ekipmanları, klasörleri, şablonları, bakım planları,
 *                      görevleri, bakım kayıtları, bildirimleri ve depo kayıtları gider.
 *                      Kullanıcıların YALNIZCA o santrale erişimi silinir; hesapları ve
 *                      diğer santrallerdeki erişimleri kalır.
 *  Holding silinince : altındaki tüm santraller + holdinge ait kullanıcı hesapları (GM
 *                      hesapları HARİÇ) gider. Başka holdinglerde aynı e-postayla açılmış
 *                      hesaplar ayrı kayıt olduğu için etkilenmez.
 *
 * Başka bir holding/santraldeki kayıtlara dokunulmaz: silinecek kayıtlara dışarıdan bir
 * kayıt bağlıysa (ör. silinecek holdingin kullanıcısına başka holdingte atanmış bir görev)
 * veritabanı silmeyi reddeder, işlem geri alınır ve kullanıcıya bildirilir.
 *
 * Her uç nokta requireAuth + requireRole("ADMIN") arkasındadır (bağlayan dosyada).
 */

const UUID_DESENI = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Yanlış şifre denemelerini sınırla (çalınmış bir oturumla şifre denemeyi zorlaştırır).
const DENEME_SINIRI = 5;
const DENEME_PENCERESI_MS = 10 * 60 * 1000;
const hataliDenemeler = new Map(); // kullanici_id -> { sayi, ilk }

function denemeSiniriAsildiMi(kullaniciId) {
  const kayit = hataliDenemeler.get(kullaniciId);
  if (!kayit) return false;
  if (Date.now() - kayit.ilk > DENEME_PENCERESI_MS) {
    hataliDenemeler.delete(kullaniciId);
    return false;
  }
  return kayit.sayi >= DENEME_SINIRI;
}

function hataliDenemeKaydet(kullaniciId) {
  const kayit = hataliDenemeler.get(kullaniciId);
  if (!kayit || Date.now() - kayit.ilk > DENEME_PENCERESI_MS) {
    hataliDenemeler.set(kullaniciId, { sayi: 1, ilk: Date.now() });
  } else {
    kayit.sayi += 1;
  }
}

async function sifreDogruMu(kullaniciId, sifre) {
  if (typeof sifre !== "string" || sifre.length === 0) return false;
  const { rows } = await pool.query(
    `SELECT sifre_hash FROM kullanici WHERE kullanici_id = $1 AND rol = 'ADMIN' AND aktif_mi = TRUE`,
    [kullaniciId]
  );
  if (!rows[0]) return false;
  return bcrypt.compare(sifre, rows[0].sifre_hash);
}

// Silinecek şablonlar: bu santrallerin şablonları, bu santrallerin klasörlerine bağlı
// şablonlar ve (holding silinirken) holdingin tüm şablonları.
const SABLON_KAPSAMI = `(
  santral_id = ANY($1::uuid[])
  OR klasor_id IN (SELECT klasor_id FROM ekipman_klasoru WHERE santral_id = ANY($1::uuid[]))
  OR ($2::uuid IS NOT NULL AND isletme_id = $2::uuid)
)`;

/** Silinecek kayıtların sayıları (önizleme için ve silme sonrası rapor için). */
async function ozetSayilari(db, santralIdleri, isletmeId) {
  const { rows } = await db.query(
    `SELECT
       (SELECT COUNT(*) FROM ekipman WHERE santral_id = ANY($1::uuid[])) AS ekipman,
       (SELECT COUNT(*) FROM ekipman_klasoru WHERE santral_id = ANY($1::uuid[])) AS klasor,
       (SELECT COUNT(*) FROM bakim_plani WHERE santral_id = ANY($1::uuid[])) AS bakim_plani,
       (SELECT COUNT(*) FROM bakim_gorevi g JOIN bakim_plani bp ON bp.plan_id = g.plan_id
         WHERE bp.santral_id = ANY($1::uuid[])) AS gorev,
       (SELECT COUNT(*) FROM bakim_kaydi k
         JOIN bakim_gorevi g ON g.gorev_id = k.gorev_id
         JOIN bakim_plani bp ON bp.plan_id = g.plan_id
         WHERE bp.santral_id = ANY($1::uuid[])) AS bakim_kaydi,
       (SELECT COUNT(*) FROM bakim_sablonu WHERE ${SABLON_KAPSAMI}) AS sablon,
       (SELECT COUNT(*) FROM depo_malzeme WHERE santral_id = ANY($1::uuid[])) AS depo_malzeme,
       (SELECT COUNT(*) FROM kullanici_santral WHERE santral_id = ANY($1::uuid[])) AS kullanici_erisimi,
       (SELECT COUNT(*) FROM kullanici WHERE $2::uuid IS NOT NULL AND isletme_id = $2::uuid AND rol <> 'ADMIN') AS kullanici_hesabi`,
    [santralIdleri, isletmeId]
  );
  const sayilar = Object.fromEntries(Object.entries(rows[0]).map(([k, v]) => [k, Number(v)]));
  sayilar.santral = santralIdleri.length;
  return sayilar;
}

/**
 * Silmeyi yürütür. Bağımlılık sırası gerçek şemadaki yabancı anahtarlara göre kurulmuştur:
 * çocuk kayıtlar önce, ebeveynler sonra silinir; hiçbir adım ötekilerin otomatik (CASCADE)
 * sırasına güvenmez, böylece sıra tahmine kalmaz.
 */
async function kapsamiSil(client, santralIdleri, isletmeId) {
  const S = santralIdleri;
  // 1) Bakım kayıtları (görevlere RESTRICT bağlı) → önce
  await client.query(
    `DELETE FROM bakim_kaydi WHERE gorev_id IN (
       SELECT g.gorev_id FROM bakim_gorevi g JOIN bakim_plani bp ON bp.plan_id = g.plan_id
       WHERE bp.santral_id = ANY($1::uuid[]))`,
    [S]
  );
  // 2) Planlar (görevleri, sorumlu satırlarını ve bildirimleri CASCADE ile götürür)
  await client.query(`DELETE FROM bakim_plani WHERE santral_id = ANY($1::uuid[])`, [S]);
  // 3) Depo: hareketler, sonra malzemeler
  await client.query(`DELETE FROM depo_cikis WHERE santral_id = ANY($1::uuid[])`, [S]);
  await client.query(`DELETE FROM depo_giris WHERE santral_id = ANY($1::uuid[])`, [S]);
  await client.query(`DELETE FROM depo_malzeme WHERE santral_id = ANY($1::uuid[])`, [S]);
  // 4) Ekipmanlar (planlar gittiği için artık serbest), 5) şablonlar, 6) klasörler
  await client.query(`DELETE FROM ekipman WHERE santral_id = ANY($1::uuid[])`, [S]);
  await client.query(`DELETE FROM bakim_sablonu WHERE ${SABLON_KAPSAMI}`, [S, isletmeId]);
  await client.query(`DELETE FROM ekipman_klasoru WHERE santral_id = ANY($1::uuid[])`, [S]);
  // 7) Kullanıcıların YALNIZCA bu santrallere erişimi
  await client.query(`DELETE FROM kullanici_santral WHERE santral_id = ANY($1::uuid[])`, [S]);
  // 8) Holding silinirken: holdinge ait kullanıcı hesapları (GM hesapları hariç)
  if (isletmeId) {
    await client.query(`DELETE FROM kullanici WHERE isletme_id = $1::uuid AND rol <> 'ADMIN'`, [isletmeId]);
  }
  // 9) Santraller, 10) holding
  await client.query(`DELETE FROM santral WHERE santral_id = ANY($1::uuid[])`, [S]);
  if (isletmeId) {
    await client.query(`DELETE FROM isletme WHERE isletme_id = $1::uuid`, [isletmeId]);
  }
}

function gecersizKimlik(res) {
  return res.status(400).json({ hata_kodu: "GECERSIZ_ID", mesaj: "Kimlik geçerli biçimde değil." });
}

// ---------------------------------------------------------------------
// ÖNİZLEME (yalnızca okur) — "Şunlar silinecek" penceresi için
// ---------------------------------------------------------------------
async function santralOzeti(req, res, next) {
  try {
    const { santral_id } = req.params;
    if (!UUID_DESENI.test(santral_id)) return gecersizKimlik(res);
    const { rows } = await pool.query(`SELECT santral_id, ad FROM santral WHERE santral_id = $1`, [santral_id]);
    if (!rows[0]) {
      return res.status(404).json({ hata_kodu: "SANTRAL_BULUNAMADI", mesaj: "Santral bulunamadı." });
    }
    const sayilar = await ozetSayilari(pool, [santral_id], null);
    res.json({ tur: "santral", ad: rows[0].ad, sayilar });
  } catch (err) {
    next(err);
  }
}

async function isletmeOzeti(req, res, next) {
  try {
    const { isletme_id } = req.params;
    if (!UUID_DESENI.test(isletme_id)) return gecersizKimlik(res);
    const { rows } = await pool.query(`SELECT isletme_id, ad FROM isletme WHERE isletme_id = $1`, [isletme_id]);
    if (!rows[0]) {
      return res.status(404).json({ hata_kodu: "ISLETME_BULUNAMADI", mesaj: "Holding bulunamadı." });
    }
    const { rows: santraller } = await pool.query(`SELECT santral_id FROM santral WHERE isletme_id = $1`, [isletme_id]);
    const sayilar = await ozetSayilari(pool, santraller.map((s) => s.santral_id), isletme_id);
    res.json({ tur: "holding", ad: rows[0].ad, sayilar });
  } catch (err) {
    next(err);
  }
}

// ---------------------------------------------------------------------
// SİLME (GM şifresi zorunlu) — tek işlem
// ---------------------------------------------------------------------
async function kaliciSilYurut(req, res, next, tur) {
  const hedefId = tur === "santral" ? req.params.santral_id : req.params.isletme_id;
  if (!UUID_DESENI.test(hedefId)) return gecersizKimlik(res);

  const kullaniciId = req.user.kullanici_id;
  if (denemeSiniriAsildiMi(kullaniciId)) {
    return res.status(429).json({
      hata_kodu: "COK_FAZLA_DENEME",
      mesaj: "Çok fazla hatalı şifre denemesi yapıldı. 10 dakika sonra tekrar deneyin. Hiçbir şey silinmedi.",
    });
  }
  try {
    if (!(await sifreDogruMu(kullaniciId, req.body && req.body.sifre))) {
      hataliDenemeKaydet(kullaniciId);
      return res.status(403).json({ hata_kodu: "SIFRE_HATALI", mesaj: "GM şifresi hatalı. Hiçbir şey silinmedi." });
    }
  } catch (err) {
    return next(err);
  }
  hataliDenemeler.delete(kullaniciId);

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    // Bağlantıyı sonsuza kadar tutmasın (havuz tıkanmasını önler)
    await client.query("SET LOCAL statement_timeout = '120s'");
    await client.query("SET LOCAL lock_timeout = '15s'");

    let hedefAdi;
    let santralIdleri;
    let isletmeId = null;

    if (tur === "santral") {
      const { rows } = await client.query(`SELECT santral_id, ad FROM santral WHERE santral_id = $1 FOR UPDATE`, [hedefId]);
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return res.status(404).json({ hata_kodu: "SANTRAL_BULUNAMADI", mesaj: "Santral bulunamadı." });
      }
      hedefAdi = rows[0].ad;
      santralIdleri = [hedefId];
    } else {
      const { rows } = await client.query(`SELECT isletme_id, ad FROM isletme WHERE isletme_id = $1 FOR UPDATE`, [hedefId]);
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return res.status(404).json({ hata_kodu: "ISLETME_BULUNAMADI", mesaj: "Holding bulunamadı." });
      }
      hedefAdi = rows[0].ad;
      // GM hesabı bu holdinge bağlıysa, hesabı yanlışlıkla silmemek için durdur.
      const { rows: adminler } = await client.query(
        `SELECT ad_soyad FROM kullanici WHERE isletme_id = $1 AND rol = 'ADMIN'`,
        [hedefId]
      );
      if (adminler.length > 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          hata_kodu: "ADMIN_HESABI_VAR",
          mesaj: `Bu holdinge bağlı Platform Admin (GM) hesabı var (${adminler.map((a) => a.ad_soyad).join(", ")}). GM hesapları silinmez; önce hesabın holding bağlantısını kaldırın. Hiçbir şey silinmedi.`,
        });
      }
      const { rows: santraller } = await client.query(
        `SELECT santral_id FROM santral WHERE isletme_id = $1 FOR UPDATE`,
        [hedefId]
      );
      santralIdleri = santraller.map((s) => s.santral_id);
      isletmeId = hedefId;
    }

    const silinen = await ozetSayilari(client, santralIdleri, isletmeId);
    await kapsamiSil(client, santralIdleri, isletmeId);
    await client.query("COMMIT");

    console.log(
      JSON.stringify({ olay: "KALICI_SILME", tur, hedef_id: hedefId, hedef_ad: hedefAdi, yapan: kullaniciId, silinen })
    );
    res.json({
      mesaj: tur === "santral" ? `"${hedefAdi}" santrali ve bağlı tüm kayıtları silindi.` : `"${hedefAdi}" holdingi ve bağlı tüm kayıtları silindi.`,
      silinen,
    });
  } catch (err) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // bağlantı zaten kopmuş olabilir
      }
    }
    if (err.code === "23503") {
      // Silinecek kayıtlara, silme kapsamının DIŞINDAN bir kayıt bağlı — hiçbir şey silinmedi.
      console.error("Kalıcı silme durduruldu (bağlı kayıt):", err.table, err.constraint);
      return res.status(409).json({
        hata_kodu: "BASKA_KAYITLAR_BAGLI",
        mesaj:
          "Silme durduruldu ve hiçbir şey silinmedi: silinecek kayıtlara, silme kapsamının dışındaki bir holding/santraldeki kayıtlar bağlı " +
          `(tablo: ${err.table || "bilinmiyor"}). Önce o bağlantıyı kaldırın.`,
      });
    }
    if (err.code === "57014" || err.code === "55P03") {
      return res.status(503).json({
        hata_kodu: "ZAMAN_ASIMI",
        mesaj: "Silme çok uzun sürdüğü için durduruldu ve hiçbir şey silinmedi. Biraz sonra tekrar deneyin.",
      });
    }
    next(err);
  } finally {
    if (client) client.release();
  }
}

const santralKaliciSil = (req, res, next) => kaliciSilYurut(req, res, next, "santral");
const isletmeKaliciSil = (req, res, next) => kaliciSilYurut(req, res, next, "holding");

module.exports = { santralOzeti, isletmeOzeti, santralKaliciSil, isletmeKaliciSil };
