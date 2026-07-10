# Activer l'envoi réel SOUVERAIN du portail (mbbssarl.ch) — runbook

Cloisonnement : NE PAS utiliser le Mailu médical (mediadmin.ch). Le portail a sa
propre identité sur rivedegier.mbbssarl.ch + clé DKIM dédiée (dossier ./dkim).

## 1) DNS (zone mbbssarl.ch, Hostinger) — voir DNS-records-rivedegier.txt
   - TXT  rivedegier                  = v=spf1 ip4:76.13.55.44 ~all
   - TXT  rdg2026._domainkey.rivedegier = v=DKIM1; k=rsa; p=...
   - TXT  _dmarc.rivedegier (option)  = v=DMARC1; p=none; rua=mailto:postmaster@mbbssarl.ch
   Vérif : dig +short TXT rdg2026._domainkey.rivedegier.mbbssarl.ch

## 2) Transport d'envoi (isolé du médical)
   Pointer SMTP_* vers un relais/soumission DÉDIÉ au portail (PAS le Mailu médical).
   L'envelope-from doit être @rivedegier.mbbssarl.ch pour aligner SPF.
   (Option simple : un compte SMTP de soumission dédié au domaine du portail.)

## 3) Variables (.env) à ajouter quand la mairie a donné son accord
   REAL_DELIVERY=true
   DELIVERY_ALLOWED_DOMAINS=ville-rivedegier.fr
   DKIM_KEY_PATH=/app/dkim/rdg2026.private   # monter ./dkim:/app/dkim:ro
   DKIM_DOMAIN=rivedegier.mbbssarl.ch
   DKIM_SELECTOR=rdg2026
   MAIL_FROM=Portail Rive-de-Gier <portail@rivedegier.mbbssarl.ch>
   # + SMTP_HOST/PORT/USER/PASS du relais dédié

## 4) Vérifier
   - docker compose up -d --build ; log doit afficher "signature DKIM active"
   - envoi test -> entête DKIM-Signature d=rivedegier.mbbssarl.ch s=rdg2026
   - https://www.mail-tester.com (viser 10/10 : SPF+DKIM+DMARC alignés)

NB : tant que REAL_DELIVERY!=true, tout part vers la boîte démo (Gmail), NON signé.
