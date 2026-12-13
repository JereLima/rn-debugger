import { addDebug, debugAsyncStorage, debugFirestore } from "rn-debugger/expo";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as RNFBFirestore from "@react-native-firebase/firestore";

addDebug({ reactDevTools: true }); // PRIMEIRA linha — antes de tudo
debugAsyncStorage(AsyncStorage);
// Instrumenta o Firestore passando o módulo RNFB direto: o SDK patcheia os
// prototypes das referências (a API modular delega pra eles), então funciona
// mesmo com exports somente-leitura — sem fachada. As telas podem importar
// direto de "@react-native-firebase/firestore" (o CRUD usa a fachada fs de
// "@/lib/firebase", que também é capturada). Ops aparecem nas abas
// Console ([fs]), Network (firestore://) e Firestore.
debugFirestore(RNFBFirestore);

import { DarkTheme, DefaultTheme, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useColorScheme } from 'react-native';

import { AnimatedSplashOverlay } from '@/components/animated-icon';
import AppTabs from '@/components/app-tabs';

SplashScreen.preventAutoHideAsync();

export default function TabLayout() {
  const colorScheme = useColorScheme();
  return (
    <ThemeProvider value={colorScheme === 'dark' ? DarkTheme : DefaultTheme}>
      <AnimatedSplashOverlay />
      <AppTabs />
    </ThemeProvider>
  );
}
