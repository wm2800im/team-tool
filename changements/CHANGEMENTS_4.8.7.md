# 4.8.7 — Journal des trajets

- Journal en bas de l’historique : auteur, date d’action, date du trajet, groupes et conducteurs avant/après.
- Validation et correction enregistrées dans la même transaction que le trajet ; suppression conservée dans le journal ; aucune entrée pour une validation identique.
- Récupération des dernières écritures historiques disponibles sans attribuer une validation à tort. Les données privées Delle restent séparées.
- Baseline historique V2, qui préserve les métadonnées et le journal ; les lignes sont sérialisées pour éviter les tableaux imbriqués Firestore. Aucune modification des règles Firebase.
