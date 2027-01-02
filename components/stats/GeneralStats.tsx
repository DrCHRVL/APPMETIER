import { Card, CardHeader, CardTitle, CardContent } from '../ui/card';
import { Enquete } from '@/types/interfaces';
import { ResultatAudience } from '@/types/audienceTypes';
import { ContentieuxId, ContentieuxDefinition } from '@/types/userTypes';
import { useAudience } from '@/hooks/useAudience';
import { useMemo } from 'react';
import { Pie } from 'react-chartjs-2';
import { Chart as ChartJS, ArcElement, Tooltip, Legend, CategoryScale, LinearScale, PointElement, LineElement, BarElement } from 'chart.js';
import { Line } from 'react-chartjs-2';
import ChartDataLabels from 'chartjs-plugin-datalabels';
import { useTags } from '@/hooks/useTags';
import { computeActeStats } from '@/hooks/useActeStats';
import { TooltipProvider, TooltipRoot, TooltipTrigger, TooltipContent } from '../ui/tooltip';
import { getYearlyStats } from '@/utils/audienceStats';
import { avecResultatsInstruction } from '@/lib/stats/renvoiCore.mjs';
import type { DossierInstruction } from '@/types/instructionTypes';
// Procédures terminées, durées, défèrements, comparatif N-1, répartition par
// service et suivi JIRS/PG : les règles vivent dans le module PARTAGÉ
// lib/stats/ecranCore.mjs — même source que le connecteur Claude web
// (outil `stats_ecran`), pour que l'agent lise EXACTEMENT ces nombres.
import {
  proceduresTerminees,
  dureesMoyennes,
  deferementsAnnee,
  ouverturesAnnee,
  actesAnnee,
  comparatifAnneePrecedente,
  repartitionServices,
  suiviParquetExterieur,
} from '@/lib/stats/ecranCore.mjs';
import { detectActesAberrants } from '@/utils/acteAnomalies';
import { Flag, AlertTriangle } from 'lucide-react';

ChartJS.register(
  ArcElement,
  Tooltip,
  Legend,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  ChartDataLabels
);

import { getServiceColor } from '@/utils/chartColors';

const EURO = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });

interface GeneralStatsProps {
  enquetes: Enquete[];
  selectedYear: number;
  contentieuxId?: string;
  enquetesByContentieux?: Map<ContentieuxId, Enquete[]>;
  contentieuxDefs?: ContentieuxDefinition[];
  /** Dossiers d'instruction du périmètre : leurs jugements sur renvoi entrent
   *  dans les lignes condamnations / prison / amendes du comparatif N-1. */
  instructions?: DossierInstruction[];
}

export const GeneralStats = ({ enquetes, selectedYear, contentieuxId, enquetesByContentieux, contentieuxDefs, instructions }: GeneralStatsProps) => {
  const { audienceState } = useAudience();
  const { getServicesFromTags } = useTags();
  const currentDate = new Date();

  // IDs des enquêtes du contentieux actif (pour filtrer les résultats d'audience)
  const enqueteIds = useMemo(() => new Set(enquetes.map(e => e.id)), [enquetes]);

  // Résultats d'audience scopés au contentieux actif (ou tous si global).
  // Filtrage sur le champ explicite `contentieuxId` du résultat (legacy → crimorg).
  const scopedResultats = useMemo(() => {
    const all = audienceState?.resultats || {};
    if (contentieuxId === 'global') return all;
    return Object.fromEntries(
      Object.entries(all).filter(([, r]) => {
        const ctx = r.contentieuxId || 'crimorg';
        // Les procédures de permanence (résultats directs) portent un enqueteId
        // synthétique absent de la liste des enquêtes : sans le `|| isDirectResult`,
        // elles étaient exclues des stats par contentieux alors que les cartes
        // cherchent explicitement à les additionner (directResultsFiltered) — d'où
        // un écart avec l'export PDF, qui les compte lui.
        return ctx === contentieuxId && (r.isDirectResult === true || enqueteIds.has(r.enqueteId));
      })
    );
  }, [audienceState?.resultats, enqueteIds, contentieuxId]);

  // Procédures terminées de l'année (règles dans ecranCore) : enquêtes
  // archivées jugées dans l'année + procédures directes de permanence, le
  // chiffre-phare excluant classements sans suite et ouvertures d'information.
  const termineesAnnee = useMemo(
    () => proceduresTerminees(scopedResultats, enquetes, selectedYear),
    [scopedResultats, enquetes, selectedYear],
  );
  const enquetesTerminees: Enquete[] = termineesAnnee.enquetesTerminees;
  const enquetesTermineesFiltered: Enquete[] = termineesAnnee.termineesHorsClOi;
  const directResults: ResultatAudience[] = termineesAnnee.directes;
  const directResultsFiltered: ResultatAudience[] = termineesAnnee.directesHorsClOi;
  const classementsCount = termineesAnnee.classements;
  const oiCount = termineesAnnee.ouverturesInformation;

  // Stock actuel d'enquêtes en cours (tous millésimes) — même population pour
  // la carte « Nombre d'enquêtes en cours » et la durée moyenne « en cours ».
  const allEnquetesEnCours = enquetes.filter(e => e.statut === 'en_cours');

  // Suivi JIRS / PG — enquêtes actives pendant l'année sélectionnée
  const suiviStats: { total: number; jirs: Enquete[]; pg: Enquete[]; lesDeux: Enquete[] } = useMemo(
    () => suiviParquetExterieur(scopedResultats, enquetes, selectedYear),
    [scopedResultats, enquetes, selectedYear],
  );

  const getMonthsToShow = () => {
    const lastMonth = selectedYear === currentDate.getFullYear() ?
      currentDate.getMonth() : 11;
    return Array.from({ length: lastMonth + 1 }, (_, i) => i);
  };

  // Durées moyennes : enquêtes terminées dans l'année, et ancienneté du stock
  // d'enquêtes en cours (tous millésimes) — règles dans ecranCore.
  const durees = useMemo(
    () => dureesMoyennes(scopedResultats, enquetes, selectedYear),
    [scopedResultats, enquetes, selectedYear],
  );
  const averageDurationTerminees = durees.termineesJours;
  const averageDurationEnCours = durees.enCoursJours;

  // Actes rattachés à leur année réelle (date de l'acte / de la prolongation),
  // toutes enquêtes confondues — pas à l'année d'ouverture de l'enquête.
  const acteStats = useMemo(() => actesAnnee(enquetes, selectedYear), [enquetes, selectedYear]);

  // Actes à date aberrante (sur tout le périmètre, pour aider à les localiser
  // et corriger — indépendamment de l'année sélectionnée).
  const actesAberrants = useMemo(() => detectActesAberrants(enquetes), [enquetes]);

  // Comparatif N-1 (règles dans ecranCore)
  const prevYear = selectedYear - 1;
  const comparison = useMemo(
    () => comparatifAnneePrecedente(scopedResultats, enquetes, selectedYear, new Date(), {
      resultatsAudience: avecResultatsInstruction(scopedResultats, instructions || []),
    }),
    [scopedResultats, enquetes, selectedYear, instructions],
  );

  // Répartition par service (règles dans ecranCore) : population « globale » =
  // enquêtes créées dans l'année ∪ enquêtes jugées dans l'année, plus les
  // procédures directes ; population « terminées » = les seules jugées.
  const services = useMemo(
    () => repartitionServices(scopedResultats, enquetes, selectedYear, (e: Enquete) => getServicesFromTags(e.tags)),
    [scopedResultats, enquetes, selectedYear, getServicesFromTags],
  );
  const toRecord = (liste: { service: string; count: number }[]) =>
    liste.reduce((acc, { service, count }) => { acc[service] = count; return acc; }, {} as Record<string, number>);
  const sortedCombinedServiceStats = toRecord(services.global);
  const sortedTerminatedServiceStats = toRecord(services.terminees);

  const serviceEntries = Object.entries(sortedCombinedServiceStats);
  const serviceColors: Record<string, string> = {};
  serviceEntries.forEach(([service, _], index) => {
    serviceColors[service] = getServiceColor(service, index);
  });

  // Estimation de charge : chiffre brut et assumé (35 min par acte ou
  // prolongation), moyennes calculées sur la période réellement écoulée —
  // tout vient d'ecranCore.actesAnnee.
  const round1 = (nombre: number) => Math.round(nombre * 10) / 10;
  const tempsEstimeHeures = acteStats.tempsEstimeHeures;
  const tempsEstimeMinutesRestantes = acteStats.tempsEstimeMinutesRestantes;
  const moyenneActesParSemaine = acteStats.moyenneActesParSemaine;
  const moyenneActesParMois = acteStats.moyenneActesParMois;
  const moyenneTempsParSemaine = acteStats.moyenneTempsParSemaineHeures;
  const moyenneTempsParMois = acteStats.moyenneTempsParMoisHeures;

  // Défèrements de l'année, à leur date réelle (règles dans ecranCore) :
  // `detailParMois` alimente l'infobulle nominative de la courbe.
  const deferements = useMemo(
    () => deferementsAnnee(scopedResultats, selectedYear, { enquetes }),
    [scopedResultats, selectedYear, enquetes],
  );
  const totalDeferementsYear = deferements.total;

  // Ouvertures de l'année : toutes les enquêtes CRÉÉES dans l'année, quel que
  // soit leur statut actuel (une enquête ouverte en mars et déjà jugée en juin
  // reste une ouverture de l'année — c'est un flux, pas un stock).
  const ouvertures = useMemo(
    () => ouverturesAnnee(enquetes, selectedYear),
    [enquetes, selectedYear],
  );

  // === Statistiques par contentieux (uniquement pour la vue globale) ===
  const isGlobal = contentieuxId === 'global' && enquetesByContentieux && contentieuxDefs;
  const enabledDefs = useMemo(() => (contentieuxDefs || []).filter(d => d.enabled !== false).sort((a, b) => a.order - b.order), [contentieuxDefs]);

  const contentieuxStats = useMemo(() => {
    if (!isGlobal) return null;
    const allResultats = audienceState?.resultats || {};

    return enabledDefs.map(def => {
      const cEnquetes = enquetesByContentieux!.get(def.id) || [];
      const cEnqueteIds = new Set(cEnquetes.map(e => e.id));

      // Scoped resultats for this contentieux
      const cResultats = Object.fromEntries(
        Object.entries(allResultats).filter(([, r]) => {
          const ctx = r.contentieuxId || 'crimorg';
          return ctx === def.id && (r.isDirectResult === true || cEnqueteIds.has(r.enqueteId));
        })
      );

      // Procédures terminées (hors classements et OI)
      const cTerminees = cEnquetes.filter(e => {
        if (e.statut !== 'archive') return false;
        const ar = Object.values(cResultats).find(r => r.enqueteId === e.id);
        if (!ar?.dateAudience) return false;
        if (ar.isClassement || ar.isOI) return false;
        return new Date(ar.dateAudience).getFullYear() === selectedYear;
      });
      const cDirectFiltered = Object.values(cResultats)
        .filter(r => r.isDirectResult && !r.isClassement && !r.isOI && new Date(r.dateAudience).getFullYear() === selectedYear);
      const totalTerminees = cTerminees.length + cDirectFiltered.length;

      // Durée moyenne terminées
      const durTerminees = cTerminees.reduce((res, e) => {
        const ar = Object.values(cResultats).find(r => r.enqueteId === e.id);
        if (!ar?.dateAudience || !e.dateDebut) return res;
        const start = new Date(e.dateDebut);
        const end = new Date(ar.dateAudience);
        if (isNaN(start.getTime()) || isNaN(end.getTime())) return res;
        const duree = Math.floor((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
        if (duree < 0) return res;
        return { total: res.total + duree, count: res.count + 1 };
      }, { total: 0, count: 0 });
      const avgDuration = durTerminees.count > 0 ? Math.round(durTerminees.total / durTerminees.count) : 0;

      // Enquêtes en cours
      const enCours = cEnquetes.filter(e => e.statut === 'en_cours').length;

      // Actes de l'année (même calcul que la carte principale : rattachés à
      // leur date réelle). L'ancien comptage lisait des tags `category: 'acte'`
      // qui n'existent nulle part — la répartition restait toujours vide.
      const cActes = computeActeStats(cEnquetes, selectedYear).totalAvecProlongations;

      // Déférements par mois
      const deferementsParMois: Record<number, number> = {};
      for (let m = 0; m <= 11; m++) deferementsParMois[m] = 0;
      Object.values(cResultats).forEach(r => {
        if (r.nombreDeferes && r.dateDefere) {
          const date = new Date(r.dateDefere);
          if (date.getFullYear() === selectedYear) {
            deferementsParMois[date.getMonth()] = (deferementsParMois[date.getMonth()] || 0) + r.nombreDeferes;
          }
        } else {
          r.condamnations.forEach(c => {
            if (!c.defere) return;
            const dateRef = c.dateDefere || r.dateAudience;
            const date = new Date(dateRef);
            if (date.getFullYear() === selectedYear) {
              deferementsParMois[date.getMonth()] = (deferementsParMois[date.getMonth()] || 0) + 1;
            }
          });
        }
      });
      const totalDeferements = Object.values(deferementsParMois).reduce((a, b) => a + b, 0);

      // Condamnations — les relaxes en sont exclues (même population que la
      // carte « Condamnations » de la page Résultats d'audience).
      const totalCondamnations = Object.values(cResultats)
        .filter(r => new Date(r.dateAudience).getFullYear() === selectedYear)
        .reduce((acc, r) => acc + r.condamnations.filter(c => !c.isRelaxe).length, 0);

      return {
        def,
        totalTerminees,
        avgDuration,
        enCours,
        totalActes: cActes,
        deferementsParMois,
        totalDeferements,
        totalCondamnations,
      };
    });
  }, [isGlobal, enabledDefs, enquetesByContentieux, audienceState?.resultats, selectedYear]);

  // Helper pour afficher les tendances (money = formatage EUR du delta)
  const DiffBadge = ({ diff, suffix = '', money = false }: { diff: number; suffix?: string; money?: boolean }) => {
    if (diff === 0) return <span className="text-xs text-gray-400">=</span>;
    const isPositive = diff > 0;
    const formatted = money
      ? new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(diff)
      : `${diff}${suffix}`;
    return (
      <span className={`text-xs font-semibold ${isPositive ? 'text-green-600' : 'text-red-500'}`}>
        {isPositive ? '+' : ''}{formatted}
      </span>
    );
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
        {/* Carte Total des procédures terminées */}
        <Card>
          <CardHeader>
            <CardTitle>Total des procédures terminées</CardTitle>
            <p className="text-sm text-gray-500">Hors classements sans suite et ouvertures d'information</p>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">
              {enquetesTermineesFiltered.length + directResultsFiltered.length}
            </div>
            <div className="mt-4 pt-4 border-t space-y-1">
              {getMonthsToShow().map(month => (
                <div key={month} className="flex justify-between text-sm">
                  <span>{new Date(selectedYear, month).toLocaleString('default', { month: 'long' })}:</span>
                  <span className="font-medium">{termineesAnnee.parMois[month] || 0}</span>
                </div>
              ))}
            </div>
            {/* Subdivision par contentieux */}
            {isGlobal && contentieuxStats && contentieuxStats.length > 0 && (
              <div className="mt-4 pt-4 border-t">
                <p className="text-xs font-medium text-gray-500 mb-2">Par contentieux</p>
                <div className="space-y-1">
                  {contentieuxStats.filter(s => s.totalTerminees > 0).map(s => (
                    <div key={s.def.id} className="flex justify-between items-center text-sm">
                      <div className="flex items-center gap-2">
                        <div className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ backgroundColor: s.def.color }} />
                        <span className="text-gray-700">{s.def.label}</span>
                      </div>
                      <span className="font-semibold">{s.totalTerminees}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="mt-3 pt-3 border-t">
              <p className="text-xs text-gray-400">
                Total avec OI et classements sans suite : <span className="font-semibold">{enquetesTerminees.length + directResults.length}</span>
              </p>
              <p className="text-xs text-gray-400">
                dont {oiCount} ouverture{oiCount > 1 ? 's' : ''} d'information et {classementsCount} classement{classementsCount > 1 ? 's' : ''} sans suite
              </p>
            </div>
          </CardContent>
        </Card>

        {/* Carte Durée moyenne */}
        <Card>
          <CardHeader>
            <CardTitle>Durée moyenne</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">{Math.round(averageDurationTerminees)} jours</div>
            <p className="text-sm text-gray-500">Pour les enquêtes préliminaires terminées</p>
            <div className="mt-2 pt-2 border-t">
              <div className="text-sm">Enquêtes en cours: {Math.round(averageDurationEnCours)} jours</div>
            </div>
            {/* Subdivision par contentieux */}
            {isGlobal && contentieuxStats && contentieuxStats.length > 0 && (
              <div className="mt-4 pt-4 border-t">
                <p className="text-xs font-medium text-gray-500 mb-2">Par contentieux (terminées)</p>
                <div className="space-y-1">
                  {contentieuxStats.filter(s => s.avgDuration > 0).map(s => (
                    <div key={s.def.id} className="flex justify-between items-center text-sm">
                      <div className="flex items-center gap-2">
                        <div className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ backgroundColor: s.def.color }} />
                        <span className="text-gray-700">{s.def.label}</span>
                      </div>
                      <span className="font-semibold">{s.avgDuration} jours</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Carte Actes d'enquête (ecranCore.actesAnnee) */}
        <Card>
          <CardHeader>
            <CardTitle>Actes d'enquête en préliminaire</CardTitle>
            <p className="text-sm text-gray-500">
              Actes et prolongations réalisés en {selectedYear} (rattachés à leur date, toutes enquêtes confondues)
            </p>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">{acteStats.totalAvecProlongations}</div>
            <p className="text-sm text-gray-500 mb-4">
              Moyenne de {round1(acteStats.totalAvecProlongations / (acteStats.enquetesAvecActes || 1))} actes/prolongations par enquête concernée ({acteStats.enquetesAvecActes} enquête{acteStats.enquetesAvecActes > 1 ? 's' : ''})
            </p>

            <div className="bg-gray-50 p-3 rounded-md mb-4">
              <div className="text-sm font-medium mb-1">Estimation du temps de traitement total</div>
              <div className="text-lg font-bold">
                {tempsEstimeHeures}h{tempsEstimeMinutesRestantes > 0 ? tempsEstimeMinutesRestantes : ''}
              </div>
              <div className="text-xs text-gray-500">
                Basé sur une moyenne de 35 min par acte ou prolongation
              </div>
              <div className="text-sm mt-2">
                Moyenne hebdomadaire : {moyenneActesParSemaine} actes ({moyenneTempsParSemaine}h)
                <br/>
                Moyenne mensuelle : {moyenneActesParMois} actes ({moyenneTempsParMois}h)
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex justify-between">
                <span>Écoutes</span>
                <span className="font-bold">{acteStats.ecoutes}</span>
              </div>
              <div className="flex justify-between">
                <span>Géolocalisations</span>
                <span className="font-bold">{acteStats.geolocalisations}</span>
              </div>
              <div className="flex justify-between">
                <span>Autres actes</span>
                <span className="font-bold">{acteStats.autresActes}</span>
              </div>
              <div className="pt-2 mt-2 border-t">
                <div className="flex justify-between">
                  <span>Prolongations totales</span>
                  <span className="font-bold">{acteStats.totalProlongations}</span>
                </div>
                <div className="text-sm text-gray-500 mt-1">
                  Écoutes: {acteStats.prolongationsEcoutes} | Géoloc: {acteStats.prolongationsGeo} | Autres: {acteStats.prolongationsAutres}
                </div>
                <div className="flex justify-between mt-2 text-sm">
                  <span>Moyenne de prolongations par acte</span>
                  <span className="font-semibold">
                    {acteStats.totalActes > 0 ? (acteStats.totalProlongations / acteStats.totalActes).toFixed(2) : '0'}
                  </span>
                </div>
              </div>
            </div>
            {/* Actes à date aberrante : repérage pour correction */}
            {actesAberrants.length > 0 && (
              <div className="mt-4 pt-4 border-t">
                <div className="flex items-center gap-1.5 text-amber-600 mb-1">
                  <AlertTriangle className="h-3.5 w-3.5 flex-shrink-0" />
                  <p className="text-xs font-semibold">
                    {actesAberrants.length} acte{actesAberrants.length > 1 ? 's' : ''} à vérifier (date incohérente)
                  </p>
                </div>
                <p className="text-[11px] text-gray-500 mb-2">
                  Date manifestement erronée : ces actes sont exclus des estimations ci-dessus.
                  Corrigez leur date de fin dans la fiche enquête concernée.
                </p>
                <div className="space-y-1">
                  {actesAberrants.map((a, idx) => (
                    <div key={`${a.enqueteId}-${a.type}-${a.libelle}-${idx}`} className="flex justify-between gap-2 text-xs">
                      <span className="text-gray-700 truncate" title={`${a.enqueteNumero} · ${a.type} · ${a.libelle}`}>
                        {a.enqueteNumero} · {a.type} · {a.libelle}
                      </span>
                      <span className="text-amber-600 flex-shrink-0">{a.raison}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Répartition par contentieux */}
            {isGlobal && contentieuxStats && contentieuxStats.filter(s => s.totalActes > 0).length > 0 && (() => {
              const actesData = contentieuxStats.filter(s => s.totalActes > 0).sort((a, b) => b.totalActes - a.totalActes);
              const totalActesGlobal = actesData.reduce((a, s) => a + s.totalActes, 0);
              return (
                <div className="mt-4 pt-4 border-t">
                  <p className="text-xs font-medium text-gray-500 mb-2">Répartition par contentieux</p>
                  <div className="flex items-center gap-4">
                    <div className="h-[120px] w-[120px] flex-shrink-0">
                      <Pie
                        data={{
                          labels: actesData.map(s => s.def.label),
                          datasets: [{
                            data: actesData.map(s => s.totalActes),
                            backgroundColor: actesData.map(s => s.def.color),
                          }],
                        }}
                        options={{
                          responsive: true,
                          maintainAspectRatio: false,
                          plugins: {
                            legend: { display: false },
                            datalabels: { display: false },
                            tooltip: {
                              callbacks: {
                                label: (ctx) => {
                                  const pct = totalActesGlobal > 0 ? ((ctx.raw as number / totalActesGlobal) * 100).toFixed(0) : '0';
                                  return ` ${ctx.label}: ${ctx.raw} (${pct}%)`;
                                }
                              }
                            },
                          },
                        }}
                      />
                    </div>
                    <div className="space-y-1 flex-grow">
                      {actesData.map(s => (
                        <div key={s.def.id} className="flex justify-between items-center text-xs">
                          <div className="flex items-center gap-1.5">
                            <div className="w-2 h-2 rounded-full flex-shrink-0" style={{ backgroundColor: s.def.color }} />
                            <span>{s.def.label}</span>
                          </div>
                          <span className="font-semibold">
                            {s.totalActes} ({totalActesGlobal > 0 ? ((s.totalActes / totalActesGlobal) * 100).toFixed(0) : 0}%)
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              );
            })()}
          </CardContent>
        </Card>

        {/* Carte Suivi instances supérieures */}
        {suiviStats.total > 0 && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Flag className="h-4 w-4 text-amber-500" />
                Suivi parquet extérieur
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-3xl font-bold">{suiviStats.total}</div>
              <p className="text-sm text-gray-500 mb-4">
                dossier{suiviStats.total > 1 ? 's' : ''} suivi{suiviStats.total > 1 ? 's' : ''}
              </p>

              <div className="space-y-3">
                <div className="flex items-center justify-between bg-blue-50 p-2.5 rounded-lg border border-blue-200">
                  <div className="flex items-center gap-2">
                    <Flag className="h-3.5 w-3.5 text-blue-600" />
                    <span className="text-sm font-medium text-blue-800">JIRS</span>
                  </div>
                  <span className="text-lg font-bold text-blue-700">{suiviStats.jirs.length}</span>
                </div>
                <div className="flex items-center justify-between bg-purple-50 p-2.5 rounded-lg border border-purple-200">
                  <div className="flex items-center gap-2">
                    <Flag className="h-3.5 w-3.5 text-purple-600" />
                    <span className="text-sm font-medium text-purple-800">Parquet Général</span>
                  </div>
                  <span className="text-lg font-bold text-purple-700">{suiviStats.pg.length}</span>
                </div>
                {suiviStats.lesDeux.length > 0 && (
                  <div className="text-xs text-gray-500 text-center pt-1 border-t">
                    dont {suiviStats.lesDeux.length} suivi{suiviStats.lesDeux.length > 1 ? 's' : ''} par les deux
                  </div>
                )}
              </div>

              {/* Liste des dossiers */}
              <div className="mt-4 pt-3 border-t space-y-1">
                <p className="text-xs font-medium text-gray-500 mb-1.5">Dossiers concernés :</p>
                {[...new Map([...suiviStats.jirs, ...suiviStats.pg].map(e => [e.id, e])).values()].map(e => {
                  const isJIRS = e.tags.some(t => t.category === 'suivi' && t.value === 'JIRS');
                  const isPG = e.tags.some(t => t.category === 'suivi' && t.value === 'PG');
                  return (
                    <div key={e.id} className="flex items-center justify-between text-xs">
                      <span className="text-gray-700 truncate mr-2">{e.numero}</span>
                      <div className="flex gap-1 flex-shrink-0">
                        {isJIRS && (
                          <span className="px-1.5 py-0.5 bg-blue-100 text-blue-700 rounded text-[10px] font-medium">JIRS</span>
                        )}
                        {isPG && (
                          <span className="px-1.5 py-0.5 bg-purple-100 text-purple-700 rounded text-[10px] font-medium">PG</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </CardContent>
          </Card>
        )}

        {/* Carte Enquêtes en cours */}
        <Card>
          <CardHeader>
            <CardTitle>Nombre d'enquêtes en cours</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">{allEnquetesEnCours.length}</div>
            <p className="text-sm text-gray-500 mb-4">enquête{allEnquetesEnCours.length > 1 ? 's' : ''} en cours au total</p>

            {/* Subdivision par contentieux */}
            {isGlobal && contentieuxStats && contentieuxStats.length > 0 && (
              <div className="mb-4 p-3 bg-gray-50 rounded-md">
                <p className="text-xs font-medium text-gray-500 mb-2">Par contentieux</p>
                <div className="space-y-1">
                  {contentieuxStats.filter(s => s.enCours > 0).map(s => (
                    <div key={s.def.id} className="flex justify-between items-center text-sm">
                      <div className="flex items-center gap-2">
                        <div className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ backgroundColor: s.def.color }} />
                        <span className="text-gray-700">{s.def.label}</span>
                      </div>
                      <span className="font-semibold">{s.enCours}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="bg-blue-50 p-3 rounded-md mb-4">
              <div className="text-sm font-medium text-blue-800">Ouvertes depuis le début de l'année {selectedYear}</div>
              <div className="text-2xl font-bold text-blue-700">{ouvertures.total}</div>
            </div>

            <div className="pt-3 border-t">
              <p className="text-sm font-medium mb-2">Ouvertures par mois ({selectedYear})</p>
              <div className="space-y-1">
                {getMonthsToShow().map(month => (
                  <div key={month} className="flex justify-between text-sm">
                    <span>{new Date(selectedYear, month).toLocaleString('default', { month: 'long' })}</span>
                    <span className="font-medium">{ouvertures.parMois[month] || 0}</span>
                  </div>
                ))}
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Carte Déférements */}
        <Card>
          <CardHeader>
            <CardTitle>Évolution des déférements</CardTitle>
            <p className="text-sm text-gray-500">Toutes enquêtes confondues</p>
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold mb-1">
              {totalDeferementsYear}
              <span className="text-base font-normal text-gray-500 ml-2">déférement{totalDeferementsYear > 1 ? 's' : ''} en {selectedYear}</span>
            </div>
            <p className="text-xs text-gray-400 mb-4">
              Déférements rattachés à leur date réelle (date de déférement), toutes enquêtes confondues
              (y compris en attente d'audience, OI et classements). Ce total peut différer du « Dont
              déférements » de l'orientation, qui ne compte que les dossiers jugés dans l'année.
            </p>
            {(() => {
              const monthsToShow = getMonthsToShow();

              // Mode global : une courbe par contentieux
              if (isGlobal && contentieuxStats && contentieuxStats.filter(s => s.totalDeferements > 0).length > 0) {
                const activeStats = contentieuxStats.filter(s => s.totalDeferements > 0);
                return (
                  <>
                    <div style={{ width: '100%', height: '300px' }}>
                      <Line
                        data={{
                          labels: monthsToShow.map(month =>
                            new Date(selectedYear, month).toLocaleString('default', { month: 'short' })
                          ),
                          datasets: activeStats.map(s => ({
                            label: s.def.label,
                            data: monthsToShow.map(month => s.deferementsParMois[month] || 0),
                            borderColor: s.def.color,
                            backgroundColor: s.def.color + '20',
                            tension: 0.3,
                            fill: false,
                            borderWidth: 2,
                            pointRadius: 3,
                          })),
                        }}
                        options={{
                          responsive: true,
                          maintainAspectRatio: false,
                          scales: {
                            y: { beginAtZero: true, ticks: { stepSize: 1 } }
                          },
                          plugins: {
                            legend: { display: false },
                            datalabels: { display: false },
                          }
                        }}
                      />
                    </div>
                    <div className="flex flex-wrap justify-center gap-3 mt-3">
                      {activeStats.map(s => (
                        <div key={s.def.id} className="flex items-center gap-1.5 text-xs">
                          <div className="w-3 h-1 rounded" style={{ backgroundColor: s.def.color }} />
                          <span>{s.def.label}</span>
                          <span className="font-semibold">({s.totalDeferements})</span>
                        </div>
                      ))}
                    </div>
                  </>
                );
              }

              // Mode individuel : courbe simple (détail nominatif fourni par ecranCore)
              const deferementsDetailParMois = monthsToShow.map(month => ({
                count: deferements.parMois[month] || 0,
                dossiers: (deferements.detailParMois[month] || []) as string[],
              }));

              return (
                <div style={{ width: '100%', height: '300px' }}>
                  <Line
                    data={{
                      labels: monthsToShow.map(month =>
                        new Date(selectedYear, month).toLocaleString('default', { month: 'long' })
                      ),
                      datasets: [{
                        label: 'Déférements',
                        data: deferementsDetailParMois.map(d => d.count),
                        borderColor: '#3498db',
                        backgroundColor: 'rgba(52, 152, 219, 0.1)',
                        tension: 0.3,
                        fill: true
                      }]
                    }}
                    options={{
                      responsive: true,
                      maintainAspectRatio: false,
                      scales: {
                        y: { beginAtZero: true, ticks: { stepSize: 1 } }
                      },
                      plugins: {
                        legend: { display: false },
                        datalabels: { display: false },
                        tooltip: {
                          callbacks: {
                            afterBody: (tooltipItems) => {
                              const index = tooltipItems[0]?.dataIndex;
                              if (index === undefined) return '';
                              const detail = deferementsDetailParMois[index];
                              if (!detail || detail.dossiers.length === 0) return '';
                              return ['', 'Dossiers :', ...detail.dossiers.map(d => `  • ${d}`)];
                            }
                          }
                        }
                      }
                    }}
                  />
                </div>
              );
            })()}
          </CardContent>
        </Card>
      </div>

      {/* Comparatif N/N-1 (chiffres calculés dans ecranCore) */}
      {comparison.donneesAnneePrecedente && (
        <Card>
          <CardHeader>
            <CardTitle>Comparatif {prevYear} / {selectedYear}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
              {([
                { libelle: 'Procédures terminées', ligne: comparison.proceduresTerminees },
                { libelle: 'Condamnations', ligne: comparison.condamnations },
                { libelle: 'Prison ferme (mois)', ligne: comparison.prisonFermeMois, suffix: ' mois' },
                { libelle: 'Amendes totales', ligne: comparison.amendes, money: true },
                { libelle: 'Déférements', ligne: comparison.deferements },
              ]).map(({ libelle, ligne, suffix, money }) => (
                <div key={libelle} className="text-center p-3 bg-gray-50 rounded-lg">
                  <div className="text-xs text-gray-500 mb-1">{libelle}</div>
                  <div className="text-sm text-gray-400">{prevYear}: {money ? EURO.format(ligne.anneePrecedente) : ligne.anneePrecedente}</div>
                  <div className="text-lg font-bold">{selectedYear}: {money ? EURO.format(ligne.annee) : ligne.annee}</div>
                  <DiffBadge diff={ligne.evolution} suffix={suffix} money={money} />
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Répartition globale par service */}
      <Card className="col-span-full">
        <CardHeader>
          <CardTitle>Répartition globale par service ({selectedYear})</CardTitle>
          <p className="text-sm text-gray-500">Enquêtes en cours et enquêtes terminées</p>
        </CardHeader>
        <CardContent className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="flex flex-wrap gap-4">
            {Object.entries(sortedCombinedServiceStats).map(([service, count]) => (
              <div
                key={service}
                className="flex items-center gap-2 min-w-[200px] bg-gray-50 p-2 rounded"
              >
                <div
                  className="w-3 h-3 flex-shrink-0 rounded-full"
                  style={{ backgroundColor: serviceColors[service] }}
                />
                <span className="text-sm flex-grow whitespace-nowrap">{service}</span>
                <span className="font-bold">{count}</span>
              </div>
            ))}
          </div>
          <div className="h-[300px] flex items-center justify-center">
            <Pie
              data={{
                labels: Object.keys(sortedCombinedServiceStats),
                datasets: [{
                  data: Object.values(sortedCombinedServiceStats),
                  backgroundColor: Object.keys(sortedCombinedServiceStats).map(service => serviceColors[service])
                }]
              }}
              options={{
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                  legend: { display: false },
                  tooltip: {
                    callbacks: {
                      label: (context) => {
                        const value = context.raw as number;
                        const total = Object.values(sortedCombinedServiceStats).reduce((a, b) => a + b, 0);
                        const percentage = ((value / total) * 100).toFixed(1);
                        return `${context.label}: ${value} (${percentage}%)`;
                      }
                    }
                  },
                  datalabels: {
                    color: '#fff',
                    font: { weight: 'bold', size: 11 },
                    formatter: (value: number) => {
                      const total = Object.values(sortedCombinedServiceStats).reduce((a, b) => a + b, 0);
                      const percentage = ((value / total) * 100).toFixed(0);
                      if (value < 2) return '';
                      return `${value}\n${percentage}%`;
                    },
                    anchor: 'center', align: 'center', offset: 0
                  }
                },
                layout: { padding: { top: 20, bottom: 20, left: 20, right: 20 } }
              }}
            />
          </div>
        </CardContent>
      </Card>

      {/* Répartition par service des enquêtes terminées */}
      <Card className="col-span-full">
        <CardHeader>
          <CardTitle>Répartition par service des enquêtes terminées ({selectedYear})</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="flex flex-wrap gap-4">
            <TooltipProvider>
              {Object.entries(sortedTerminatedServiceStats).map(([service, count]) => {
                const enquetesForService = enquetesTerminees.filter(e => {
                  const servicesFromTags = getServicesFromTags(e.tags);
                  return servicesFromTags.includes(service);
                });
                const directResultsForService = Object.values(scopedResultats)
                  .filter(r => r.isDirectResult &&
                               r.service === service &&
                               new Date(r.dateAudience).getFullYear() === selectedYear);
                return (
                  <TooltipRoot key={service} delayDuration={300}>
                    <TooltipTrigger asChild>
                      <div className="flex items-center gap-2 min-w-[200px] bg-gray-50 p-2 rounded hover:bg-gray-100 cursor-help transition-colors">
                        <div className="w-3 h-3 flex-shrink-0 rounded-full" style={{ backgroundColor: serviceColors[service] }} />
                        <span className="text-sm flex-grow whitespace-nowrap">{service}</span>
                        <span className="font-bold">{count}</span>
                      </div>
                    </TooltipTrigger>
                    <TooltipContent side="right" className="max-w-md max-h-96 overflow-y-auto">
                      <div className="space-y-2">
                        <p className="font-semibold mb-2">{service} - Enquêtes terminées :</p>
                        {enquetesForService.length > 0 && (
                          <div className="space-y-1">
                            <p className="text-xs font-medium text-gray-300 mb-1">Enquêtes préliminaires :</p>
                            {enquetesForService.map(e => {
                              const audienceResult = Object.values(scopedResultats).find(r => r.enqueteId === e.id);
                              return (
                                <div key={e.id} className="text-xs">
                                  {e.numero} - {audienceResult?.dateAudience ?
                                    new Date(audienceResult.dateAudience).toLocaleDateString('fr-FR') :
                                    'Date inconnue'}
                                </div>
                              );
                            })}
                          </div>
                        )}
                        {directResultsForService.length > 0 && (
                          <div className="space-y-1 mt-2">
                            <p className="text-xs font-medium text-gray-300 mb-1">CRPC/Déférés :</p>
                            {directResultsForService.map((r, idx) => (
                              <div key={`direct-${idx}`} className="text-xs">
                                {r.numeroAudience || 'N/A'} - {new Date(r.dateAudience).toLocaleDateString('fr-FR')}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </TooltipContent>
                  </TooltipRoot>
                );
              })}
            </TooltipProvider>
          </div>
          <div className="h-[300px] flex items-center justify-center">
            <Pie
              data={{
                labels: Object.keys(sortedTerminatedServiceStats),
                datasets: [{
                  data: Object.values(sortedTerminatedServiceStats),
                  backgroundColor: Object.keys(sortedTerminatedServiceStats).map(service => serviceColors[service])
                }]
              }}
              options={{
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                  legend: { display: false },
                  tooltip: {
                    callbacks: {
                      label: (context) => {
                        const value = context.raw as number;
                        const total = Object.values(sortedTerminatedServiceStats).reduce((a, b) => a + b, 0);
                        const percentage = ((value / total) * 100).toFixed(1);
                        return `${context.label}: ${value} (${percentage}%)`;
                      }
                    }
                  },
                  datalabels: {
                    color: '#fff',
                    font: { weight: 'bold', size: 11 },
                    formatter: (value: number) => {
                      const total = Object.values(sortedTerminatedServiceStats).reduce((a, b) => a + b, 0);
                      const percentage = ((value / total) * 100).toFixed(0);
                      if (value < 2) return '';
                      return `${value}\n${percentage}%`;
                    },
                    anchor: 'center', align: 'center', offset: 0
                  }
                },
                layout: { padding: { top: 20, bottom: 20, left: 20, right: 20 } }
              }}
            />
          </div>
        </CardContent>
      </Card>
    </div>
  );
};
