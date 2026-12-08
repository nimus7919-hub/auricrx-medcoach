import uiI18n from "../i18n";
import AsyncStorage from '@react-native-async-storage/async-storage';
import SmartNotificationService from './smartNotifications';

export interface HealthMetric {
  id: string;
  type: 'blood_pressure' | 'weight' | 'blood_sugar' | 'heart_rate' | 'temperature' | 'oxygen_saturation' | 'pain_level' | 'mood' | 'energy_level' | 'sleep_hours' | 'steps' | 'custom';
  value: number;
  unit: string;
  timestamp: string;
  notes?: string;
  medicationId?: string; // If related to medication
  tags?: string[]; // For categorization
}

export interface MedicationAdherence {
  medicationId: string;
  medicationName: string;
  scheduledDoses: number;
  takenDoses: number;
  missedDoses: number;
  adherenceRate: number; // 0-100%
  lastTaken: string;
  nextScheduled: string;
  streak: number; // Consecutive days taken
  averageDelay: number; // Minutes late on average
  consistency: number; // 0-1, how consistent timing is
}

export interface SideEffect {
  id: string;
  medicationId: string;
  medicationName: string;
  symptom: string;
  severity: 1 | 2 | 3 | 4 | 5; // 1=mild, 5=severe
  startDate: string;
  endDate?: string;
  duration: number; // in days
  frequency: 'rare' | 'occasional' | 'frequent' | 'constant';
  notes?: string;
  reported: boolean; // Whether reported to doctor
}

class HealthMetricsService {
  private static instance: HealthMetricsService;
  private metrics: HealthMetric[] = [];
  private adherence: Map<string, MedicationAdherence> = new Map();
  private sideEffects: SideEffect[] = [];
  private smartNotifications: SmartNotificationService;

  static getInstance(): HealthMetricsService {
    if (!HealthMetricsService.instance) {
      HealthMetricsService.instance = new HealthMetricsService();
    }
    return HealthMetricsService.instance;
  }

  constructor() {
    this.smartNotifications = SmartNotificationService.getInstance();
  }

  async initialize() {
    try {
      await this.loadSavedData();
      console.log('✅ Health Metrics Service initialized');
    } catch (error) {
      console.error('❌ Failed to initialize Health Metrics Service:', error);
    }
  }

  private async loadSavedData() {
    try {
      const [metricsData, adherenceData, sideEffectsData] = await Promise.all([
        AsyncStorage.getItem('health_metrics'),
        AsyncStorage.getItem('medication_adherence'),
        AsyncStorage.getItem('side_effects')
      ]);

      if (metricsData) {
        this.metrics = JSON.parse(metricsData);
      }
      if (adherenceData) {
        const adherence = JSON.parse(adherenceData);
        this.adherence = new Map(Object.entries(adherence));
      }
      if (sideEffectsData) {
        this.sideEffects = JSON.parse(sideEffectsData);
      }
    } catch (error) {
      console.error('Failed to load saved data:', error);
    }
  }

  private async saveData() {
    try {
      await Promise.all([
        AsyncStorage.setItem('health_metrics', JSON.stringify(this.metrics)),
        AsyncStorage.setItem('medication_adherence', JSON.stringify(Object.fromEntries(this.adherence))),
        AsyncStorage.setItem('side_effects', JSON.stringify(this.sideEffects))
      ]);
    } catch (error) {
      console.error('Failed to save data:', error);
    }
  }

  // Health Metrics Management
  async addMetric(metric: Omit<HealthMetric, 'id' | 'timestamp'>) {
    const newMetric: HealthMetric = {
      ...metric,
      id: `metric_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      timestamp: new Date().toISOString()
    };

    this.metrics.push(newMetric);
    await this.saveData();

    // Update smart notifications with usage pattern
    if (metric.medicationId) {
      await this.smartNotifications.updateUsagePattern(metric.medicationId, newMetric.timestamp);
    }

    return newMetric;
  }

  async getMetrics(type?: string, days?: number): Promise<HealthMetric[]> {
    let filtered = this.metrics;

    if (type) {
      filtered = filtered.filter(m => m.type === type);
    }

    if (days) {
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - days);
      filtered = filtered.filter(m => new Date(m.timestamp) >= cutoff);
    }

    return filtered.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  }

  async getLatestMetric(type: string): Promise<HealthMetric | null> {
    const metrics = await this.getMetrics(type, 30); // Last 30 days
    return metrics.length > 0 ? metrics[0] : null;
  }

  // Medication Adherence Tracking
  async updateAdherence(medicationId: string, medicationName: string, taken: boolean, scheduledTime?: string) {
    const existing = this.adherence.get(medicationId);
    const now = new Date().toISOString();

    if (existing) {
      if (taken) {
        existing.takenDoses++;
        existing.lastTaken = now;
        
        // Calculate delay if scheduled time provided
        if (scheduledTime) {
          const delay = (new Date(now).getTime() - new Date(scheduledTime).getTime()) / (1000 * 60); // minutes
          existing.averageDelay = (existing.averageDelay + delay) / 2;
        }

        // Update streak
        const lastTakenDate = new Date(existing.lastTaken);
        const today = new Date();
        const daysDiff = Math.floor((today.getTime() - lastTakenDate.getTime()) / (1000 * 60 * 60 * 24));
        
        if (daysDiff <= 1) {
          existing.streak++;
        } else {
          existing.streak = 1;
        }
      } else {
        existing.missedDoses++;
        existing.streak = 0;
      }

      existing.adherenceRate = (existing.takenDoses / (existing.takenDoses + existing.missedDoses)) * 100;
    } else {
      // Create new adherence record
      this.adherence.set(medicationId, {
        medicationId,
        medicationName,
        scheduledDoses: 1,
        takenDoses: taken ? 1 : 0,
        missedDoses: taken ? 0 : 1,
        adherenceRate: taken ? 100 : 0,
        lastTaken: taken ? now : '',
        nextScheduled: scheduledTime || now,
        streak: taken ? 1 : 0,
        averageDelay: 0,
        consistency: 1
      });
    }

    await this.saveData();
    return this.adherence.get(medicationId);
  }

  async getAdherence(medicationId?: string): Promise<MedicationAdherence[]> {
    const adherence = Array.from(this.adherence.values());
    return medicationId ? adherence.filter(a => a.medicationId === medicationId) : adherence;
  }

  async getOverallAdherence(): Promise<number> {
    const allAdherence = await this.getAdherence();
    if (allAdherence.length === 0) return 0;

    const totalAdherence = allAdherence.reduce((sum, a) => sum + a.adherenceRate, 0);
    return totalAdherence / allAdherence.length;
  }

  // Side Effect Monitoring
  async addSideEffect(sideEffect: Omit<SideEffect, 'id'>) {
    const newSideEffect: SideEffect = {
      ...sideEffect,
      id: `side_effect_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
    };

    this.sideEffects.push(newSideEffect);
    await this.saveData();
    return newSideEffect;
  }

  async updateSideEffect(id: string, updates: Partial<SideEffect>) {
    const index = this.sideEffects.findIndex(se => se.id === id);
    if (index !== -1) {
      this.sideEffects[index] = { ...this.sideEffects[index], ...updates };
      await this.saveData();
      return this.sideEffects[index];
    }
    return null;
  }

  async getSideEffects(medicationId?: string): Promise<SideEffect[]> {
    return medicationId ? 
      this.sideEffects.filter(se => se.medicationId === medicationId) : 
      this.sideEffects;
  }

  async getActiveSideEffects(): Promise<SideEffect[]> {
    return this.sideEffects.filter(se => !se.endDate);
  }

  // Trend Analysis
  // Trend analysis, value-based insights and health-report recommendations were removed: they interpreted
  // health values (e.g. "blood pressure is elevated"), which the app must not do (COFEPRIS/FDA). Nothing called them.

  // Utility methods
  async deleteMetric(id: string) {
    this.metrics = this.metrics.filter(m => m.id !== id);
    await this.saveData();
  }

  async deleteSideEffect(id: string) {
    this.sideEffects = this.sideEffects.filter(se => se.id !== id);
    await this.saveData();
  }

  // Getter methods
  getMetricsCount(): number {
    return this.metrics.length;
  }

  getSideEffectsCount(): number {
    return this.sideEffects.length;
  }

  getActiveSideEffectsCount(): number {
    return this.sideEffects.filter(se => !se.endDate).length;
  }
}

export default HealthMetricsService;
