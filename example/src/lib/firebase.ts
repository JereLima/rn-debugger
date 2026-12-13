/**
 * Firebase do app de exemplo (React Native Firebase v27).
 *
 * Funciona no esquema "solta os arquivos e pronto": no nativo, a configuração
 * vem dos arquivos que você joga na raiz de `example/`:
 *   - google-services.json      (Android)
 *   - GoogleService-Info.plist (iOS)
 *
 * O config plugin `@react-native-firebase/app` copia esses arquivos para os
 * projetos nativos durante o prebuild (os caminhos estão em `app.json`, nos
 * campos `ios.googleServicesFile` e `android.googleServicesFile`).
 *
 * NÃO chame initializeApp() no iOS/Android — o SDK nativo se configura sozinho
 * a partir desses arquivos. No web o React Native Firebase cai para o
 * firebase-js-sdk, que exige initializeApp() com a config de um *web app* do
 * seu projeto (veja FIREBASE.md).
 *
 * Aqui as telas usam `fs.*` como ponto único de import do Firestore.
 * O `debugFirestore()` do rn-debugger patcheia os prototypes das referências,
 * então imports diretos de `@react-native-firebase/firestore` nas telas
 * também são capturados — a fachada é conveniência, não requisito.
 */
import { getApp } from '@react-native-firebase/app';
import * as RNFBFirestore from '@react-native-firebase/firestore';

/** Fachada mutável com a API modular inteira (getFirestore, addDoc, onSnapshot, ...). */
export const fs: typeof RNFBFirestore = { ...RNFBFirestore };

/**
 * Project ID que o app nativo leu dos arquivos de config.
 * Retorna null se o Firebase nativo não foi configurado — por exemplo, quando
 * o dev build foi compilado sem os arquivos (rebuild necessário) ou na web
 * sem initializeApp().
 */
export function firebaseProjectId(): string | null {
  try {
    return getApp().options.projectId ?? null;
  } catch {
    return null;
  }
}
