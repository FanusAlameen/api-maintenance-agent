# Local HTTPS test fixture

The certificate and matching private key are deliberately public test material for
`api.example.test`. They are used only by disposable loopback HTTPS tests. They
must never be used to authenticate a production service. The tests inject a
loopback connection after asserting the production transport selected a public
address and the original TLS hostname.
