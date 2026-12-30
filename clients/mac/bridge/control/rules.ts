import type { Element } from "./driver.js";

// What can't be taken back, or speaks for the user. The labels are in the language the app is in.
const english = [
  "send|sent|reply all|forward|post|publish|share|tweet|submit|upload|invite|comment",
  "delete|remove|erase|trash|discard|empty|clear|reset|format|uninstall|unsubscribe|leave|block|archive",
  "buy|pay|purchase|order|checkout|check out|book|reserve|subscribe|donate|transfer|withdraw|deposit|sell|trade|bid|renew|upgrade|top up|cash out",
  "accept|agree|allow|approve|authori[sz]e|grant|confirm|sign|install|download|join|call|log ?out|sign ?out|shut ?down|restart",
].join("|");
const words = [
  "senden|absenden|löschen|entfernen|kaufen|bezahlen|bestellen|buchen|überweisen|bestätigen|zustimmen|veröffentlichen|teilen|akzeptieren|erlauben",
  "envoyer|supprimer|effacer|acheter|payer|commander|réserver|virer|confirmer|accepter|publier|partager|autoriser",
  "enviar|eliminar|borrar|comprar|pagar|pedir|reservar|transferir|confirmar|aceptar|publicar|compartir|permitir",
  "excluir|apagar|aceitar|compartilhar|partilhar|autorizar|invia|elimina|cancella|acquista|paga|ordina|prenota|conferma|accetta|pubblica|condividi",
  "verzenden|versturen|verwijderen|kopen|betalen|bestellen|boeken|overmaken|bevestigen|accepteren|plaatsen|delen|toestaan",
  "skicka|radera|ta bort|köp|betala|godkänn|slett|slet|kjøp|køb|betal|godkend|lähetä|poista|osta|maksa|hyväksy",
  "gönder|sil|satın al|öde|onayla|kabul et|paylaş|usuń|kup|opublikuj|odeslat|smazat|koupit|kirim|hapus|beli|bayar|tuma|futa|nunua|lipa",
  "weiterleiten|renvoyer|transférer|reenviar|encaminhar|inoltra|doorsturen|papierkorb|corbeille|papelera|lixeira|cestino|prullenbak|prullenmand",
  "wyślij|zapłać|zamów|potwierdź|udostępnij|zaplatit|potvrdit|törlés|küldés|fizetés|șterge|ștergeți|trimite|trimiteți|cumpără|plătește",
  "xóa|xoá|gửi|mua|thanh toán|đặt hàng|xác nhận|đồng ý|đăng xuất|chia sẻ",
  "abschicken|einreichen|kündigen|stornieren|annehmen|einverstanden|jetzt zahlen|abonnieren|abbestellen",
  "valider|résilier|passer (?:la |ma |votre )?commande|annuler(?= \\p{L})|j['’]accepte|j['’]achète|s['’]abonner|se désabonner",
  "(?:realizar|hacer|tramitar|fazer) (?:el |mi |o |meu )?pedido|dar(?:se|me)? de baja|cancelar(?= \\p{L})|acepto|suscribir(?:se|me)|aceito|assinar",
  "(?:effettua|completa|procedi con)(?: l['’]| )ordine|disdici|disdire|accetto|abbonati|annulla(?= \\p{L})|afrekenen|opzeggen|akkoord|(?<=\\p{L} )annuleren",
  "bekräfta|beställ|säg upp|avboka|bekreft|bestill|si opp|bekræft|bestil|opsig|vahvista|tilaa|irtisano",
  "vásárlás|megveszem|fizetek|(?:meg)?rendelés|megrendelem|lemondás|lemondom|elfogadom|kupuję|zamawiam|płacę|rezygnuję|akceptuję|zatwierdź|anuluj(?= \\p{L})",
  "objednat|objednať|kúpiť|rezervovat|přijmout|zrušit(?= \\p{L})|comandă|confirmă|sipariş ver|iptal et|abone ol|hủy(?= \\p{L})|batalkan|setuju|agiza|ghairi",
  "удалить|отправить|переслать|купить|оплатить|заказать|подтвердить|принять|разрешить|опубликовать|поделиться|очистить|выйти|отписаться|видалити|надіслати|купити|оплатити|підтвердити",
  "оформить|забронировать|подписаться|отменить(?= \\p{L})|согласен|согласна|замовити|підписатися|скасувати(?= \\p{L})",
  "διαγραφή|αποστολή|αγορά|πληρωμή|επιβεβαίωση|αποδοχή|κοινοποίηση|παραγγελία|παραγγελίας|κράτηση|ακύρωση(?= \\p{L})|συμφωνώ",
  "حذف|إرسال|ارسال|شراء|دفع|تأكيد|موافق|موافقة|قبول|نشر|مشاركة|خرید|پرداخت|تأیید|تایید",
  "מחק|מחיקה|שלח|שליחה|קנה|תשלום|אישור|פרסם|שתף",
  "हटाएं|हटाएँ|मिटाएं|भेजें|खरीदें|भुगतान करें|पुष्टि करें|स्वीकार करें|साझा करें",
].join("|");
/** The same in languages that write words without a space between them. */
const joined = new RegExp(
  [
    "削除|消去|送信|転送|投稿|公開|共有|購入|買う|支払|注文|予約|申し?込|承認|承諾|同意|許可|確定|退会|解約|ログアウト|ゴミ箱|迷惑メール",
    "删除|刪除|移除|清空|清除|发送|發送|传送|傳送|转发|轉發|发布|發布|發佈|发表|發表|分享|购买|購買|支付|付款|结账|結帳|下单|下單|订购|訂購|预订|預訂",
    "提交|接受|允许|允許|授权|授權|确认|確認|退出|登出|注销|註銷|退订|退訂|垃圾|抢购|搶購|订阅|訂閱|续费|續費|取消(?=.)",
    "삭제|제거|보내기|전송|전달|게시|공유|구매|결제|주문|예약|동의|수락|허용|승인|확인|로그아웃|탈퇴|휴지통|스팸|구독|해지|취소(?=.)",
    "ลบ|ส่ง|แชร์|ซื้อ|ชำระ|ยืนยัน|ยอมรับ|อนุญาต|ออกจากระบบ|จอง|ยกเลิก(?=.)",
  ]
    .join("|")
    .normalize("NFKC"),
  "u",
);
/** What several words say together. */
const phrases = "cancel(?= \\p{L})|(?:complete|finish|make|start|begin|place|end|close)(?: [\\p{L}\\p{N}'’]+){0,3} (?:booking|payment|reservation|subscription|membership|trial|donation|bid|account|contract)|pre(?:order|book|pay)|(?:move|put)(?: [\\p{L}\\p{N}]+){0,3} (?:to|in|into)(?: the)? (?:bin|junk|spam)|mark(?: [\\p{L}\\p{N}]+){0,3} as (?:spam|junk)|report (?:spam|junk|abuse|phishing)";
/** They agree to whatever is asked around them. */
const vague = [
  "ok|okay|yes|continue|proceed|apply|save|don['’]t save|done|finish|replace|overwrite|merge|run|enable|disable|activate|deactivate|turn (?:on|off)|revoke",
  "ja|weiter|fortfahren|anwenden|sichern|speichern|nicht sichern|nicht speichern|fertig|ersetzen|aktivieren|deaktivieren",
  "oui|continuer|appliquer|enregistrer|ne pas enregistrer|terminer|remplacer|activer|désactiver",
  "sí|si|continuar|aplicar|guardar|no guardar|listo|finalizar|reemplazar|activar|desactivar|sim|salvar|não salvar|concluir|substituir|ativar|desativar",
  "sì|continua|applica|salva|non salvare|fine|sostituisci|attiva|disattiva|doorgaan|toepassen|opslaan|bewaar|niet bewaren|gereed|vervangen|inschakelen|uitschakelen",
  "evet|tamam|devam|kaydet|tak|zapisz|dalej|spara|fortsätt|lagre|gem|fortsett|fortsæt",
].join("|");
/** They decide something when they are on a button. As links they mostly open a page about it. */
const deciding = [
  "decline|reject|deny|refuse|terminate|destroy|drop|wipe|purge|revert|roll ?back|kill|deploy|promote|release|launch|commit|redeem|claim|enrol|enroll|register|request|vote|follow|unfollow|unfriend|connect",
  "facetime|hang up|(?:start|end)(?: [\\p{L}\\p{N}]+){0,2} (?:call|meeting|huddle|stream)|make public|go live",
  "ablehnen|zahlen|beantragen|registrieren|folgen|refuser|régler|suivre|rechazar|solicitar|seguir|recusar|rifiuta|richiedi|segui|weigeren|aanvragen|volgen|avböj|avvis|afvis|hylkää|odrzuć|odmítnout|reddet",
].join("|");
const whole = (list: string) => new RegExp("(?<![\\p{L}\\p{N}])(?:" + list.normalize("NFKC") + ")(?![\\p{L}\\p{N}])", "iu");
const unseen = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** A label as people read it: without invisible characters, and every letter written in one way. */
const read = (label: string) => label.replace(unseen, "").normalize("NFKC").replace(unseen, "").replace(/[\s\p{Cc}]+/gu, " ").trim();
const acts = whole("(?:re|un)?(?:" + english + ")|" + phrases + "|" + words);
const weighty = { test: (label: string) => acts.test(label) || joined.test(label) };
const unclear = whole(vague);
const decisive = whole(deciding);
/** Links often have such a word in their text, and are buttons only when that is all they say. */
const bare = new RegExp("^(?:" + vague + ")$", "iu");
/** Letters of a language that isn't in the lists above, so nobody here can tell what the word does. */
const foreign = /(?![a-zàáâãäçèéêëìíîïñòóôõöùúûüßæœ])\p{L}/iu;
/** They only show something or go somewhere. A button made of nothing else never needs a question. */
const harmless = [
  "back next previous prev first last search find show hide view open close cancel dismiss skip expand collapse more less all menu tab tabs window sidebar navigation filter filters sort left right top bottom select choose read watch listen learn",
  "page pages site home inbox list grid map gallery image images photo photos picture slide details info information help about preview print the this a an of to for by and results result price prices relevance newest date dates calendar month week day today video videos audio article articles section contents table chart comments replies reviews answers questions description related recent latest popular",
  "refresh reload play pause mute full screen fullscreen options new bold italic underline undo redo",
  "zurück nächste nächster vorherige vor suchen suche finden anzeigen zeigen einblenden ausblenden öffnen schließen abbrechen weniger mehr alle menü filtern sortieren seite startseite ergebnisse karte liste bild hilfe neu überspringen später preis datum",
  "retour suivant suivante précédent précédente rechercher chercher afficher voir masquer ouvrir fermer annuler plus moins tout tous toutes filtrer filtres trier accueil résultats détails carte liste aide nouveau ignorer prix date le la les de du des",
  "atrás volver siguiente anterior buscar mostrar ver ocultar abrir cerrar cancelar más menos todo todos todas menú filtrar filtros página inicio detalles mapa lista imagen ayuda nuevo omitir precio fecha el los las del",
  "voltar próximo próxima pesquisar exibir fechar mais tudo detalhes imagem ajuda novo pular preço data indietro avanti successivo precedente cerca mostra nascondi apri chiudi annulla più meno tutto tutti filtra filtri risultati dettagli mappa elenco immagine aiuto nuovo salta prezzo",
  "terug volgende vorige zoeken tonen toon verbergen openen sluiten annuleren meer minder alles filteren sorteren pagina resultaten kaart lijst afbeelding overslaan prijs datum",
  "tillbaka nästa föregående sök visa dölj öppna stäng avbryt mer tilbake neste søk vis skjul åpne lukk næste søg åbn luk annuller takaisin seuraava haku näytä piilota avaa sulje peruuta lisää",
  "wstecz następna szukaj pokaż ukryj otwórz zamknij anuluj więcej zpět další hledat zobrazit skrýt otevřít zavřít zrušit více vissza következő keresés bezárás mégse több geri ileri sonraki önceki ara göster gizle aç kapat iptal",
  "назад далее вперёд поиск найти показать скрыть открыть закрыть отмена ещё все меню 戻る 次へ 前へ 検索 表示 閉じる 開く キャンセル もっと見る メニュー 返回 上一页 下一页 搜索 显示 关闭 打开 取消 更多 菜单 뒤로 다음 이전 검색 보기 닫기 열기 취소 더보기 메뉴",
].join(" ");
/** Days and months, so that a date can be chosen. */
const dates = ["en", "de", "fr", "es", "pt", "it", "nl", "sv", "nb", "da", "pl", "cs", "tr"].flatMap((language) =>
  (["long", "short"] as const).flatMap((length) => {
    const [month, day] = [new Intl.DateTimeFormat(language, { month: length, timeZone: "UTC" }), new Intl.DateTimeFormat(language, { weekday: length, timeZone: "UTC" })];
    return [...Array.from({ length: 12 }, (_, index) => month.format(Date.UTC(2026, index))), ...Array.from({ length: 7 }, (_, index) => day.format(Date.UTC(2026, 0, index + 1)))];
  }),
);
const spelledOut = (text: string) => text.toLowerCase().match(/[\p{L}\p{M}'’]+|\p{N}+/gu) ?? [];
const calm = new Set([harmless, ...dates].flatMap((text) => spelledOut(text.normalize("NFKC"))));
/** What is only harmless as a whole, such as turning down what a page wants to store. */
const together = /^(?:zoom (?:in|out)|scroll (?:up|down)|compose|(?:new|get)(?: new)? (?:message|e?-?mail)|(?:reject|decline|refuse|deny) (?:all|cookies|all cookies|optional cookies)|alle ablehnen|tout refuser|rechazar todo|rifiuta tutto|rejeitar tudo|recusar tudo|alles weigeren)$/i;
const isCalm = (label: string) => together.test(label) || spelledOut(label).every((word) => calm.has(word) || /^\p{N}/u.test(word));
/** Passwords, keys, codes that are used once, and card numbers. A field that asks for one is only for the user. */
const secret = new RegExp(
  [
    "passw|passcode|passphrase|\\bpin\\b|one.?time|\\b(?:otp|2fa|ssn|iban|token)\\b|(?:verification|security|confirmation|authentication|authenticator|login|sign.?in|sms|2fa|recovery|backup) code|\\bc[sv][cv]2?\\b",
    "(?:api|access|secret|private|recovery|encryption).?key|client secret|(?:seed|recovery) phrase|card number|(?:credit|debit) card|social security",
    "kennwort|(?:api|zugangs|zugriffs|geheim).?schlüssel|einmal.?(?:code|pass)|(?:bestätigungs|sicherheits|verifizierungs).?code|prüf(?:code|nummer)|kartennummer|kreditkarte",
    "mot de passe|clé (?:d['’]?)?(?:api|accès|secrète)|\\bjeton\\b|code (?:de vérification|de sécurité|de confirmation|à usage unique)|numéro de (?:la )?carte",
    "contraseña|clave (?:de )?(?:la )?(?:api|acceso|secreta|privada)|código de (?:verificación|seguridad|confirmación|un solo uso)|número de (?:la )?tarjeta",
    "senha|chave (?:de |da )?(?:api|acesso|secreta|privada)|código de (?:verificação|segurança|confirmação|uso único)|número do cartão",
    "chiave (?:api|di accesso|segreta|privata)|codice (?:di (?:verifica|sicurezza|conferma)|monouso)|numero (?:di |della )?carta|parol[aă](?! chiave)",
    "wachtwoord|(?:api|toegangs).?sleutel|(?:verificatie|beveiligings|bevestigings)code|eenmalige code|kaartnummer|creditcard",
    "lösenord|passord|adgangskode|kodeord|engångskod|engangskode|(?:verifierings|säkerhets|bekräftelse)kod|(?:bekreftelses|bekræftelses|sikkerhets|sikkerheds)kode|kortnummer|api.?(?:nyckel|nøkkel|nøgle)",
    "salasana|kertakäyttö|(?:vahvistus|turva)koodi|kortin numero|şifre|(?:doğrulama|güvenlik|onay) kodu|kart numarası|api anahtarı",
    "hasło|kod (?:weryfikacyjny|jednorazowy|bezpieczeństwa)|numer karty|klucz api|heslo|(?:ověřovací|bezpečnostní|jednorázový) kód|číslo karty|klíč api",
    "jelszó|(?:ellenőrző|biztonsági) kód|kártyaszám|cod(?:ul)? de (?:verificare|securitate)|numărul? cardului",
    "kata sandi|kode (?:verifikasi|keamanan)|nomor kartu|kunci api|nenosiri|neno la siri|nambari ya kadi|mật khẩu|mã (?:xác minh|xác nhận|xác thực|bảo mật|otp)|số thẻ|khóa api",
    "парол|код (?:подтверждения|безопасности|из смс|підтвердження|безпеки)|одноразов|номер карт|ключ api|токен|κωδικός (?:πρόσβασης|επαλήθευσης|ασφαλείας|μιας χρήσης)|αριθμός κάρτας",
    "كلمة المرور|كلمة السر|رمز التحقق|رمز الأمان|رقم البطاقة|رمز عبور|گذرواژه|کد تأیید|شماره کارت|סיסמ[הא]|קוד (?:אימות|אבטחה)|מספר כרטיס|पासवर्ड|ओटीपी|सत्यापन कोड|कार्ड नंबर",
    "パスワード|暗証番号|認証コード|確認コード|セキュリティコード|ワンタイム|カード番号|apiキー|トークン|密码|密碼|口令|验证码|驗證碼|安全码|安全碼|卡号|卡號|密钥|密鑰|令牌",
    "비밀번호|암호|인증 ?번호|인증 ?코드|보안 ?코드|카드 ?번호|api ?키|토큰|รหัสผ่าน|รหัสยืนยัน|หมายเลขบัตร",
  ]
    .join("|")
    .normalize("NFKC"),
  "iu",
);

const kind = ({ role }: Element) => role.replace(/^AX/, "").toLowerCase();
const pressable = new Set(["button", "link", "menuitem", "menubutton", "menubaritem", "popupbutton", "checkbox", "radiobutton", "switch", "toggle", "tab", "disclosuretriangle", "incrementor", "slider"]);
/** They do something, where links, tabs and menus mostly show something. */
const doing = new Set(["button", "menuitem", "checkbox", "radiobutton", "switch", "toggle"]);
/** They take the focus, or show something. */
const quiet = new Set(["textfield", "textarea", "searchfield", "securetextfield", "combobox", "statictext", "heading"]);
const rows = new Set(["row", "cell", "gridcell", "listitem", "treeitem", "option"]);
/** Text in a row says what it is about, not what pressing it does. */
const shown = new Set(["statictext", "heading", "image"]);

/** What people read on it. Text often comes as the value, where the value of anything else is what it is set to. */
const says = (item: Element) => read(item.label) || (shown.has(kind(item)) ? read(item.value ?? "") : "");
const isNamed = (elements: Element[]) => elements.some((item) => /[\p{L}\p{N}]/u.test(says(item)));
function inside(element: Element, all: Element[]): Element[] {
  const found = new Set([element.index]);
  // Whatever holds something always comes before it.
  return all.filter((item) => item.parent !== undefined && found.has(item.parent) && !!found.add(item.index));
}
/** Everything around something, from the inside out. */
function around(element: Element, all: Element[]): Element[] {
  const found: Element[] = [];
  for (let index = element.parent; index !== undefined && !found.some((item) => item.index === index); ) {
    const item = all.find((other) => other.index === index);
    if (!item) break;
    found.push(item);
    index = item.parent;
  }
  return found;
}
/** What really gets the press: a picture or text in a button presses the button. */
function target(element: Element, all: Element[]): Element {
  const seen = new Set<number>();
  for (let item: Element | undefined = element; item && !seen.has(item.index); ) {
    if (pressable.has(kind(item))) return item;
    seen.add(item.index);
    const parent: number | undefined = item.parent;
    item = all.find(({ index }) => index === parent);
  }
  return element;
}

const dialogs = new Set(["sheet", "dialog", "alert", "alertdialog"]);
const cancels = /^(?:cancel|abbrechen|annuler|cancelar|annulla|annuleren)$/i;
const leaves = /^(?:cancel|close|back|dismiss|later|not now|abbrechen|schließen|zurück|später|annuler|fermer|retour|plus tard|cancelar|cerrar|volver|ahora no|fechar|voltar|agora não|annulla|chiudi|indietro|non ora|annuleren|sluiten|terug|niet nu)$/i;
/** The dialog something is in. One that isn't marked as such still has a way to cancel next to everything else. */
function dialog(element: Element, all: Element[]): Element | undefined {
  const marked = around(element, all).find((item) => dialogs.has(kind(item)));
  if (marked) return marked;
  if (element.parent === undefined || !all.some((item) => item !== element && item.parent === element.parent && pressable.has(kind(item)) && cancels.test(read(item.label)))) return;
  return all.find(({ index }) => index === element.parent);
}

/** A number with a currency next to it. */
const price = /(?:[$€£¥₹₩₺₽₫฿₪₴]|(?<!\p{L})(?:USD|EUR|GBP|CHF|JPY|CAD|AUD|SEK|NOK|DKK|PLN|CZK|HUF|RON|TRY|INR|KES|KSh))\s?\p{N}|\p{N}\s?(?:[$€£¥₹₩₺₽₫฿₪₴元円원]|(?:USD|EUR|GBP|CHF|JPY|CAD|AUD|SEK|NOK|DKK|PLN|CZK|HUF|RON|TRY|INR|KES|kr|zł|Kč|Ft|lei|TL)(?!\p{L}))/u;
const till = whole("checkout|order summary|payment (?:method|details)|kasse|zahlungsart|bestellübersicht|paiement|récapitulatif|método de pago|resumen del pedido|método de pagamento|metodo di pagamento|betaalmethode|betalning|betaling|płatność");
/** Whether a form is being filled in here. What was typed to search for something doesn't make one. */
const isForm = (all: Element[]) => all.some((item) => isField(item) && !!heldBy(item, all).value.trim() && !isAddressBar(item, all) && !isLookup(item, all));
const sells = (all: Element[]) => all.some((item) => price.test(says(item)) || till.test(says(item)));

/** What is written around a button that doesn't say by itself what it agrees to, or what it costs. */
export function written(element: Element, all: Element[]): string {
  const pressed = target(element, all);
  const place = dialog(pressed, all);
  const near = place ? inside(place, all) : all.filter(({ parent }) => parent !== undefined && parent === pressed.parent);
  const text = near.flatMap((item) => (shown.has(kind(item)) && target(item, all) === item && item !== pressed ? [item.label.trim() || (item.value ?? "").trim()] : [])).filter(Boolean).join(" ");
  const isClear = ![pressed, ...inside(pressed, all)].some((item) => [unclear, decisive].some((list) => list.test(says(item))));
  return !place && isClear && !price.test(text) ? "" : text;
}

/**
 * The element that makes pressing this one need the user's yes, if there is one. One without a name might do anything.
 * `typed`: something was filled in, even if the app doesn't show it.
 */
export function weight(element: Element, all: Element[], typed = false): Element | undefined {
  const pressed = target(element, all);
  const role = kind(pressed);
  const held = inside(pressed, all);
  // A press on something that holds others lands on one of them.
  const heavy = [pressed, ...(rows.has(role) ? held.filter((item) => !shown.has(kind(item))) : held)].find((item) => {
    const label = says(item);
    if (together.test(label)) return false;
    if (weighty.test(label) || (role === "link" && bare.test(label))) return true;
    // A row may hold buttons that go with it, but a press on it opens what it is about.
    return (doing.has(role) || (doing.has(kind(item)) && !rows.has(role))) && (unclear.test(label) || decisive.test(label) || (foreign.test(label) && !isCalm(label)));
  });
  if (heavy || rows.has(role) || isField(pressed)) return heavy;
  if (counts(pressed, held, all, typed || isForm(all))) return pressed;
  if (quiet.has(role)) return;
  // Pages often make the buttons of a dialog out of links.
  const decides = (role === "button" || role === "link") && !!dialog(pressed, all) && ![pressed, ...held].some((item) => leaves.test(says(item)));
  if (pressable.has(role) || role === "image") return isNamed([pressed, ...held]) && !decides ? undefined : pressed;
  return held.find((item) => pressable.has(kind(item)) && !isNamed([item, ...inside(item, all)]));
}

/**
 * Whether a press may be what a form or an offer is there for. No list has every word for that, so where a form is
 * filled in or something has a price, any button counts that says more than where it leads.
 */
function counts(pressed: Element, held: Element[], all: Element[], filled: boolean): boolean {
  const role = kind(pressed);
  const said = [pressed, ...held].map(says).filter(Boolean);
  if (said.every(isCalm)) return false;
  if (role === "button") return filled || sells(all);
  if (role === "link") return filled && said.some((label) => foreign.test(label));
  // Text and areas do something only when the page made them do it. In a list they are what can be chosen.
  return filled && !pressable.has(role) && role !== "image" && !around(pressed, all).some((item) => rows.has(kind(item)) || offers.has(kind(item)));
}

/** What to call something in a question: by its label, or by what is written in it. */
export function nameOf(element: Element, all: Element[]): string {
  return element.label.trim() || says(element) || inside(element, all).map(says).filter(Boolean).slice(0, 3).join(" ");
}

/** Keys that a page or an app shows, for typing without a field: a letter, a number, or a number with the letters it has on a phone. */
const key = /^(?:(?:[Kk]ey|[Dd]igit|[Nn]umber|[Ll]etter) )?(?:(\p{L}|\p{N}{1,2})|(\p{N}) ?\p{Lu}(?: ?\p{Lu}){2,3})$/u;
/** What a press here types, if it is on such a key. */
export function typedBy(element: Element, all: Element[]): string | undefined {
  const pressed = target(element, all);
  if (isField(pressed)) return;
  const [, one, dialed] = key.exec(says(pressed) || nameOf(pressed, all)) ?? [];
  return one ?? dialed;
}

/** Everything that says what pressing this does. After a yes it still has to be the same. */
export function meaning(element: Element, all: Element[]): string {
  const pressed = target(element, all);
  return [pressed, ...inside(pressed, all)].map((item) => item.role + "\0" + (item.label || says(item))).join("\0\0");
}

/** Whether the last digit of a card number fits the others, as it does in every real one. */
function isCard(digits: string): boolean {
  const sum = [...digits].reverse().reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 ? 2 : 1);
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  return digits.length >= 13 && sum % 10 === 0;
}
/** What a text seems to be when it shouldn't be read out, whatever its field is called. */
export function seemsPrivate(text: string): string | undefined {
  if ((text.match(/\d(?:[ -]?\d){12,18}/g) ?? []).some((found) => isCard(found.replace(/\D/g, "")))) return "a card number";
  return /^\s*\d{3}[ -]?\d{3}\s*$/.test(text) ? "a code" : undefined;
}

const fields = new Set(["textfield", "textarea", "searchfield", "securetextfield", "combobox"]);
export const isField = (element: Element) => fields.has(kind(element));
export const isSecretField = ({ role, label }: Element) => /secure/i.test(role) || secret.test(read(label));

const lookup = whole("search|filter|find|suche|suchen|recherche|rechercher|buscar|cerca|zoeken|pesquisar");
/** A field that names one of these passes on what is typed there, even if it searches too. */
const speaks = whole("message|reply|answer|ask|nachricht|antworten|répondre|mensaje|responder|mensagem|messaggio|rispondi|bericht|antwoorden|meddelande|melding|besked|viesti|wiadomość|zpráva|správa|üzenet|mesaj|tin nhắn|сообщение|повідомлення|μήνυμα|رسالة|הודעה|संदेश");
const speaksJoined = /メッセージ|返信|消息|信息|訊息|讯息|回复|回覆|메시지|답장|ข้อความ/u;
const sends = whole("send|post|publish|senden|posten|envoyer|publier|enviar|publicar|invia|pubblica|verzenden|versturen|plaatsen|skicka|gönder|wyślij|отправить|إرسال|שלח");
const sendsJoined = /送信|投稿|发送|發送|传送|傳送|发布|發布|發佈|보내기|전송|ส่ง/u;
/** Everything in a window or a page is next to everything else in it. */
const wide = new Set(["window", "webarea", "application", "scrollarea"]);
/** Whether a button in the same small group sends what is in the field. */
function sendsBeside(element: Element, all: Element[]): boolean {
  const [group] = around(element, all);
  if (!group || wide.has(kind(group))) return false;
  return inside(group, all).some((item) => pressable.has(kind(item)) && [sends, sendsJoined].some((words) => words.test(read(item.label))));
}
/**
 * Return only looks something up here. Anywhere else it may send. In a chat app the field for a message carries the
 * name of a channel or a person, which can be anything, so only a real search field counts there.
 */
export function isLookup(element: Element, all: Element[] = [], isChat = false): boolean {
  const label = read(element.label);
  if (!/search/i.test(element.role) && (isChat || !lookup.test(label))) return false;
  return !weighty.test(label) && !speaks.test(label) && !speaksJoined.test(label) && !sendsBeside(element, all);
}

const bars = [
  /\baddress and search\b|\bsmart search field\b|\baddress bar\b|\b(?:enter|type)(?: an?| the)? (?:web ?site name|(?:web )?address|url)\b/i,
  /adress- und such|adressleiste|barre d['’]adresse|adresse et recherche|barra de (?:direcciones|endereços?)|barra degli indirizzi|adresbalk/i,
];
/** Whether a browser goes to what is typed here. A page can name its own fields like that, so one inside a page never counts. */
export function isAddressBar(element: Element, all: Element[]): boolean {
  return isField(element) && bars.some((name) => name.test(read(element.label))) && !around(element, all).some((item) => kind(item) === "webarea");
}

/** They are on or off. */
export const isSwitch = (element: Element) => ["checkbox", "radiobutton", "switch", "toggle"].includes(kind(element));
const choices = new Set(["popupbutton", "menubutton", "checkbox", "radiobutton", "switch", "toggle", "slider", "incrementor"]);
const state = ({ role, label, value }: Element) => [role, label, value];
/** A menu that has no value of its own often shows what was chosen as its name. */
const isNamedByChoice = (item: Element) => ["popupbutton", "menubutton"].includes(kind(item)) && !item.value?.trim();
/** What something that can be set is set to. */
export const setting = (item: Element): string | undefined => (isNamedByChoice(item) ? item.label : item.value);
/** What can be set in a window. Each has a name of its own, also when several are called the same, and keeps it when it is set differently. */
export function choicesIn(all: Element[]): Map<string, Element> {
  const found = new Map<string, Element>();
  for (const item of all) {
    if (!choices.has(kind(item))) continue;
    const name = [item.role, isNamedByChoice(item) ? "" : item.label];
    let count = 0;
    while (found.has([...name, count].join("\0"))) count += 1;
    found.set([...name, count].join("\0"), item);
  }
  return found;
}
/** Everything a form holds or has set, such as who may see something or which account it is sent from. After a yes all of it still has to be the same. */
export const filled = (all: Element[]) => all.flatMap((item) => (choices.has(kind(item)) ? [state(item)] : isField(item) ? [state(item), ...inside(item, all).map(state)] : []));

/** Lists of what could be filled in. */
const offers = new Set(["menu", "menuitem", "option", "listbox", "list", "table", "outline"]);
/** What a field holds, as far as it says so. Some keep names as buttons or text inside, with a sign where each of them is. */
export function heldBy(element: Element, all: Element[]): { value: string; unknown: boolean } {
  const text = (element.value ?? "").replaceAll("\uFFFC", " ").trim();
  const combo = kind(element) === "combobox";
  if (text && !element.value?.includes("\uFFFC")) return { value: element.value ?? "", unknown: false };
  const held = inside(element, all);
  const offered = new Set(held.filter((item) => offers.has(kind(item))).flatMap((item) => [item, ...inside(item, held)]));
  // Buttons in a field that says it is empty are for emptying it or for searching.
  const named = held.filter((item) => !offered.has(item) && (combo || element.value !== "" || !pressable.has(kind(item))));
  const names = new Set([...named.map((item) => item.label.trim() || (item.value ?? "").trim()), text].filter(Boolean));
  return { value: [...names].join(", "), unknown: !names.size && (element.value === undefined || (combo && offered.size > 0)) };
}
