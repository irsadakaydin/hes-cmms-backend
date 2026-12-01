import { useState, useEffect, useRef } from "react";
import { istekAt } from "../lib/api";

/**
 * Kalıcı silme onay penceresi — holding ya da santral için.
 *
 * 1) Açılınca ozetYolu'ndan "neler silinecek" sayılarını çeker ve gösterir.
 * 2) GM şifresi sorar; "Kalıcı olarak sil" düğmesi şifre yazılıp sayılar yüklenmeden etkin olmaz.
 * 3) silYolu'na POST { sifre } gönderir. Sunucu hatası (yanlış şifre, "başka kayıtlar bağlı"
 *    vb.) pencerede gösterilir, pencere açık kalır. Başarılı olursa onSilindi(sonuc) çağrılır.
 */

const ETIKETLER = [
  ["santral", "santral"],
  ["ekipman", "ekipman"],
  ["klasor", "klasör"],
  ["sablon", "bakım şablonu"],
  ["bakim_plani", "bakım planı"],
  ["gorev", "bakım görevi"],
  ["bakim_kaydi", "tamamlanmış bakım kaydı (imza/fotoğraflı formlar)"],
  ["depo_malzeme", "depo malzemesi (giriş/çıkış kayıtlarıyla)"],
  ["kullanici_hesabi", "kullanıcı hesabı"],
  ["kullanici_erisimi", "kullanıcı erişimi"],
];

export default function KaliciSilmePenceresi({ tur, ad, ozetYolu, silYolu, onKapat, onSilindi }) {
  const [ozet, setOzet] = useState(null);
  const [ozetHatasi, setOzetHatasi] = useState(null);
  const [sifre, setSifre] = useState("");
  const [hata, setHata] = useState(null);
  const [gonderiliyor, setGonderiliyor] = useState(false);
  // Geri alınamaz bir işlem: iki tıklama ekran yenilenmeden önce gelse bile ikinci istek GİTMESİN.
  const gonderimSurduRef = useRef(false);

  useEffect(() => {
    let iptal = false;
    istekAt(ozetYolu)
      .then((sonuc) => {
        if (!iptal) setOzet(sonuc.sayilar);
      })
      .catch((err) => {
        if (!iptal) setOzetHatasi(err.message);
      });
    return () => {
      iptal = true;
    };
  }, [ozetYolu]);

  useEffect(() => {
    function tusaBasildi(e) {
      if (e.key === "Escape" && !gonderiliyor) onKapat();
    }
    window.addEventListener("keydown", tusaBasildi);
    return () => window.removeEventListener("keydown", tusaBasildi);
  }, [gonderiliyor, onKapat]);

  async function sil(e) {
    e.preventDefault();
    if (gonderimSurduRef.current || !ozet || !sifre) return;
    gonderimSurduRef.current = true;
    setHata(null);
    setGonderiliyor(true);
    try {
      const sonuc = await istekAt(silYolu, { method: "POST", body: JSON.stringify({ sifre }) });
      onSilindi(sonuc);
    } catch (err) {
      setHata(err.message);
      setGonderiliyor(false);
      gonderimSurduRef.current = false;
    }
  }

  const satirlar = ozet ? ETIKETLER.filter(([anahtar]) => ozet[anahtar] > 0 && !(tur === "santral" && anahtar === "santral")) : [];
  const turEtiketi = tur === "holding" ? "holdingini" : "santralini";

  return (
    <div
      role="dialog"
      aria-modal="true"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(19, 32, 28, 0.55)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
        padding: "16px",
      }}
    >
      <form
        onSubmit={sil}
        style={{
          background: "var(--surface)",
          border: "1px solid var(--line)",
          borderRadius: "14px",
          maxWidth: "520px",
          width: "100%",
          maxHeight: "90vh",
          overflow: "auto",
          padding: "20px",
        }}
      >
        <h3 style={{ marginTop: 0, color: "var(--red)" }}>
          "{ad}" {turEtiketi} kalıcı olarak sil
        </h3>

        <div className="kutuphaneBosUyari" style={{ marginBottom: "12px" }}>
          ⚠ Bu işlem GERİ ALINAMAZ. Aşağıdaki her şey tek seferde silinir; bir hata olursa hiçbir şey silinmez.
        </div>

        {!ozet && !ozetHatasi && <div className="yukleniyor">Silinecekler hesaplanıyor…</div>}
        {ozetHatasi && <div className="hataKutusu">{ozetHatasi}</div>}

        {ozet && (
          <div style={{ marginBottom: "12px" }}>
            <strong>Silinecekler:</strong>
            {satirlar.length === 0 ? (
              <div className="gorevAlt">Bağlı başka kayıt yok.</div>
            ) : (
              <ul style={{ margin: "6px 0 0", paddingLeft: "20px" }}>
                {satirlar.map(([anahtar, etiket]) => (
                  <li key={anahtar}>
                    <strong>{ozet[anahtar]}</strong> {etiket}
                  </li>
                ))}
              </ul>
            )}
            <div className="gorevAlt" style={{ marginTop: "8px" }}>
              {tur === "holding"
                ? "Holdinge ait kullanıcı hesapları da silinir. Başka holdinglerde aynı e-posta adresiyle açılmış hesaplara ve diğer holding/santrallerdeki kayıtlara dokunulmaz."
                : "Kullanıcıların yalnızca bu santrale erişimi silinir; hesapları ve diğer santrallerdeki erişimleri kalır. Diğer santral ve holdinglerdeki kayıtlara dokunulmaz."}
            </div>
          </div>
        )}

        <div className="alan">
          <label>Onaylamak için GM şifrenizi girin</label>
          <input
            type="password"
            autoComplete="current-password"
            value={sifre}
            onChange={(e) => setSifre(e.target.value)}
            placeholder="GM şifresi"
            autoFocus
          />
        </div>

        {hata && (
          <div className="hataKutusu" style={{ marginBottom: "10px" }}>
            {hata}
          </div>
        )}

        <div style={{ display: "flex", gap: "10px", justifyContent: "flex-end" }}>
          <button type="button" className="kucukButon" onClick={onKapat} disabled={gonderiliyor}>
            Vazgeç
          </button>
          <button
            type="submit"
            className="birincilButon"
            style={{ width: "auto", background: "var(--red)" }}
            disabled={gonderiliyor || !ozet || !sifre}
          >
            {gonderiliyor ? "Siliniyor…" : "Kalıcı olarak sil"}
          </button>
        </div>
      </form>
    </div>
  );
}
