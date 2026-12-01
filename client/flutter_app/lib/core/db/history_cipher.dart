import "dart:convert";
import "package:cryptography/cryptography.dart";
import "package:flutter_secure_storage/flutter_secure_storage.dart";

/// Versioned authenticated encryption. The random key never lives in the JSON file.
class HistoryCipher {
  HistoryCipher({FlutterSecureStorage? storage})
      : _storage = storage ?? const FlutterSecureStorage();
  final FlutterSecureStorage _storage;
  final AesGcm _algorithm = AesGcm.with256bits();
  static Future<SecretKey>? _creating;
  static const String _keyName = "nextbot.history.aes256.v1";
  static final List<int> _aad = utf8.encode("nextbot-history-v2");
  bool _hasUsedKey = false;

  Future<SecretKey> _key({required bool create}) async {
    final String? stored = await _storage.read(key: _keyName);
    if (stored != null) {
      final List<int> bytes = base64Decode(stored);
      if (bytes.length != 32) {
        throw const FormatException("Invalid history key");
      }
      _hasUsedKey = true;
      return SecretKey(bytes);
    }
    if (!create || _hasUsedKey) {
      throw StateError("History key unavailable; original data is preserved");
    }
    // Serialize first-key creation across simultaneous store instances.
    if (_creating != null) {
      final key = await _creating!;
      _hasUsedKey = true;
      return key;
    }
    final Future<SecretKey> creating = () async {
      final String? existing = await _storage.read(key: _keyName);
      if (existing != null) return SecretKey(base64Decode(existing));
      final SecretKey key = await _algorithm.newSecretKey();
      await _storage.write(
          key: _keyName, value: base64Encode(await key.extractBytes()));
      return key;
    }();
    _creating = creating;
    try {
      final key = await creating;
      _hasUsedKey = true;
      return key;
    } finally {
      if (identical(_creating, creating)) _creating = null;
    }
  }

  Future<String> seal(String plaintext) async {
    final SecretBox box = await _algorithm.encrypt(
      utf8.encode(plaintext),
      secretKey: await _key(create: true),
      aad: _aad,
    );
    return jsonEncode(<String, dynamic>{
      "format": "nextbot-history-v2",
      "nonce": base64Encode(box.nonce),
      "ciphertext": base64Encode(box.cipherText),
      "mac": base64Encode(box.mac.bytes),
    });
  }

  Future<String> open(Map<String, dynamic> envelope) async {
    if (envelope["format"] != "nextbot-history-v2") {
      throw const FormatException("Unsupported history format");
    }
    final SecretBox box = SecretBox(
      base64Decode(envelope["ciphertext"] as String),
      nonce: base64Decode(envelope["nonce"] as String),
      mac: Mac(base64Decode(envelope["mac"] as String)),
    );
    return utf8.decode(await _algorithm.decrypt(box,
        secretKey: await _key(create: false), aad: _aad));
  }
}
