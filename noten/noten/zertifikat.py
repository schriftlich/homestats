"""Selbst signiertes Zertifikat für den HTTPS-Port.

Browser geben Mikrofon und MIDI nur auf HTTPS-Seiten frei. Umbrel liefert Apps
über HTTP aus, deshalb bringt die App einen eigenen HTTPS-Port mit.
"""
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

TAGE = 800  # Apple-Geräte lehnen mehr als 825 Tage ab


def _gueltig(cert: Path, key: Path, name: str) -> bool:
    if not (cert.exists() and key.exists()):
        return False
    try:
        c = x509.load_pem_x509_certificate(cert.read_bytes())
        namen = c.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
        rest = c.not_valid_after_utc - datetime.now(timezone.utc)
        return name in namen.get_values_for_type(x509.DNSName) and rest > timedelta(days=30)
    except (ValueError, x509.ExtensionNotFound):
        return False


def sicherstellen(ordner: Path, name: str) -> tuple[Path, Path]:
    cert, key = ordner / "https.crt", ordner / "https.key"
    if _gueltig(cert, key, name):
        return cert, key
    ordner.mkdir(parents=True, exist_ok=True)
    schluessel = ec.generate_private_key(ec.SECP256R1())
    wer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    jetzt = datetime.now(timezone.utc)
    c = (
        x509.CertificateBuilder()
        .subject_name(wer)
        .issuer_name(wer)
        .public_key(schluessel.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(jetzt - timedelta(days=1))
        .not_valid_after(jetzt + timedelta(days=TAGE))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName(name), x509.DNSName("localhost")]), False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), True)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), False)
        .sign(schluessel, hashes.SHA256())
    )
    key.unlink(missing_ok=True)
    with os.fdopen(os.open(key, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as f:
        f.write(schluessel.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    cert.write_bytes(c.public_bytes(serialization.Encoding.PEM))
    return cert, key
