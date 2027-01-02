import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '../ui/dialog';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { useState, useEffect, useMemo, FormEvent } from 'react';
import { Label } from '../ui/label';
import { DateUtils } from '@/utils/dateUtils';
import { formatDuree } from '@/utils/acteUtils';
import { DureeActeUnit } from '@/types/interfaces';
import { useToast } from '@/contexts/ToastContext';
import { AlertCircle } from 'lucide-react';

interface ProlongationValidationModalProps {
  isOpen: boolean;
  onClose: () => void;
  onValidate: (date: string, duration: string, dureeUnit?: DureeActeUnit) => void;
  originalStartDate?: string;
  originalDuration?: string;
  originalDureeUnit?: DureeActeUnit;
  poseDate?: string;
  // Date de fin actuelle de l'acte (inclut les prolongations déjà validées)
  currentDateFin?: string;
  // Unité de la prolongation (peut différer de l'acte initial — ex: géoloc 15j puis prolongations 1 mois)
  prolongationDureeUnit?: DureeActeUnit;
  defaultProlongationDuree?: string;
  /** Retire la demande en attente (refus / non-lieu à prolongation du JLD).
   *  `false` = rien n'a pu être retiré (acte introuvable) : pas de toast de succès. */
  onRetirer?: () => boolean | void;
}

export const ProlongationValidationModal = ({
  isOpen,
  onClose,
  onValidate,
  originalStartDate,
  originalDuration,
  originalDureeUnit = 'jours',
  poseDate,
  currentDateFin,
  prolongationDureeUnit = 'jours',
  defaultProlongationDuree,
  onRetirer,
}: ProlongationValidationModalProps) => {
  const defaultDuration = defaultProlongationDuree ?? ({ mois: '1', heures: '48', jours: '30' }[prolongationDureeUnit]);
  const [date, setDate] = useState('');
  const [duration, setDuration] = useState(defaultDuration);
  const { showToast } = useToast();

  useEffect(() => {
    if (isOpen) {
      // Date LOCALE du jour (toISOString donnerait la veille entre minuit et 1 h/2 h).
      const now = new Date();
      setDate(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`);
      setDuration(defaultDuration);
    }
  }, [isOpen, defaultDuration]);

  // Date de fin actuelle de l'acte : utiliser currentDateFin (qui inclut les prolongations)
  // ou recalculer depuis les données initiales si non fournie
  const initialEndDate = (() => {
    if (currentDateFin) return currentDateFin;
    const ref = poseDate || originalStartDate;
    if (!ref || !originalDuration) return null;
    return DateUtils.calculateEndDateWithUnit(ref, originalDuration, originalDureeUnit);
  })();

  // La date de prolongation/autorisation doit être renseignée DANS la fenêtre de
  // validité de l'acte : au plus tard à sa date de fin. Une date postérieure est
  // bloquée (l'utilisateur doit antidater dans la fenêtre). Pour prolonger un acte
  // échu, il faut donc antidater l'autorisation au plus tard à sa date de fin.
  const refStartDate = poseDate || originalStartDate;
  const dateError = useMemo(() => {
    if (!date) return null;
    if (initialEndDate && DateUtils.isAfter(date, initialEndDate)) {
      return `La date de prolongation ne peut pas être postérieure à la date de fin de l'acte (${DateUtils.formatDate(initialEndDate)}). Antidatez la prolongation dans la fenêtre de validité.`;
    }
    if (refStartDate && DateUtils.isAfter(refStartDate, date)) {
      return `La date de prolongation ne peut pas être antérieure au début de l'acte (${DateUtils.formatDate(refStartDate)}).`;
    }
    return null;
  }, [date, initialEndDate, refStartDate]);

  const calculatedEndDate = useMemo(
    () => (initialEndDate && duration ? DateUtils.calculateEndDateWithUnit(initialEndDate, duration, prolongationDureeUnit) : null),
    [duration, initialEndDate, prolongationDureeUnit]
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (dateError) {
      showToast(dateError, 'error');
      return;
    }
    try {
      onValidate(date, duration, prolongationDureeUnit);
      showToast('Prolongation validée', 'success');
      setTimeout(() => onClose(), 500);
    } catch (error) {
      showToast('Erreur lors de la validation', 'error');
    }
  };

  const handleRetirer = () => {
    if (!onRetirer) return;
    if (!window.confirm("Retirer la demande de prolongation en attente ?\n\nÀ utiliser en cas de refus ou de non-lieu à prolongation du JLD : l'acte reprend son état sans prolongation.")) return;
    if (onRetirer() === false) {
      showToast('Demande introuvable — rien n\'a été retiré', 'error');
      return;
    }
    showToast('Demande de prolongation retirée', 'success');
    onClose();
  };

  const isMois = prolongationDureeUnit === 'mois';

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="sm:max-w-[425px]">
        <DialogHeader>
          <DialogTitle>Validation de la prolongation</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="text-sm text-gray-600 space-y-1">
            <p>Date d'autorisation initiale : {DateUtils.formatDate(originalStartDate || '')}</p>
            <p>Date de pose : {DateUtils.formatDate(poseDate || '')}</p>
            <p>
              Durée initiale :{' '}
              {formatDuree(originalDuration || '0', originalDureeUnit)}
            </p>
            <p>Date de fin initiale : <span className="font-medium">{DateUtils.formatDate(initialEndDate || '')}</span></p>
          </div>

          {dateError && (
            <div className="bg-red-50 border-l-4 border-red-400 p-4">
              <div className="flex items-center">
                <AlertCircle className="h-5 w-5 text-red-400 mr-2 flex-shrink-0" />
                <p className="text-sm text-red-700">{dateError}</p>
              </div>
            </div>
          )}

          <div className="space-y-2">
            <Label>Date de prolongation JLD</Label>
            <Input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              required
              className={dateError ? 'border-red-400' : ''}
            />
          </div>

          <div className="space-y-2">
            <Label>Durée autorisée ({prolongationDureeUnit})</Label>
            {isMois ? (
              <div className="flex items-center gap-2 p-2 bg-blue-50 rounded border border-blue-200 text-sm text-blue-900">
                <span className="font-semibold">{formatDuree(duration, 'mois')} calendaire{duration === '1' ? '' : 's'}</span>
                <span className="text-blue-600">(fixé par la loi)</span>
              </div>
            ) : (
              <Input
                type="number"
                min="1"
                value={duration}
                onChange={(e) => setDuration(e.target.value)}
                required
              />
            )}
          </div>

          {calculatedEndDate && (
            <div className="text-sm text-gray-600 space-y-1">
              <p>Nouvelle date de fin : <span className="font-medium">{DateUtils.formatDate(calculatedEndDate)}</span></p>
              {!isMois && (
                <p>Durée totale : {parseInt(originalDuration || '0') + parseInt(duration)} {prolongationDureeUnit}</p>
              )}
            </div>
          )}

          <DialogFooter>
            {onRetirer && (
              <Button
                type="button"
                variant="ghost"
                className="sm:mr-auto text-red-600 hover:text-red-700 hover:bg-red-50"
                onClick={handleRetirer}
                title="Refus ou non-lieu à prolongation du JLD : retire la demande en attente"
              >
                Retirer la demande
              </Button>
            )}
            <Button type="button" variant="outline" onClick={onClose}>
              Annuler
            </Button>
            <Button type="submit" disabled={!!dateError}>
              Valider la prolongation
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
